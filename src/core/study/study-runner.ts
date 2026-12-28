// Runs a scenario file's declared analyses for every case and gathers the results into one
// report. Pure and deterministic: the app runs it in the analysis worker and
// `node src/cli/sim95.ts run` runs it from the command line.
import { commandPathName, compareControlLoop } from "../maneuvers/control-loop.ts";
const RAD_TO_DEG = 180 / Math.PI;
import { predictContacts } from "../access/contacts.ts";
import { analyzeCoverage, type AnalysisProgress, type CoverageOptions } from "../access/coverage.ts";
import type { CoverageVisibilityKernel } from "../access/coverage-kernel.ts";
import { stationLighting } from "../environment/lighting.ts";
import { liveNetworkEdges, type LiveTopologyCache } from "../network/live-network.ts";
import { simulateMission } from "../scenario/mission.ts";
import { linkBudget } from "../network/link-budget.ts";
import { routeNetwork } from "../network/network.ts";
import { runMetric } from "./metric-run.ts";
import { findSensorContacts, type ContactTargetRef } from "../access/sensor-contacts.ts";
import { applyStudyCase, resolveStudyCases, satelliteIdsOf, type ResolvedCase, type StudyAnalysis } from "./study.ts";
import type { Mission } from "../types.ts";

export type StudyCell = string | number | boolean | null;

export interface StudyTable {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly StudyCell[])[];
}

/** A headline figure as a number, for plots and sweeps; null when it has no value (no pass, no route). */
export interface StudyFigure {
  readonly label: string;
  readonly value: number | null;
  readonly unit: string;
}

export interface StudyAnalysisResult {
  readonly analysisId: string;
  readonly kind: StudyAnalysis["kind"];
  readonly title: string;
  readonly caseId: string | null;
  readonly caseName: string;
  /** Headline figures, in display order. */
  readonly summary: readonly (readonly [string, string])[];
  /** The same figures as numbers, where they are numbers. */
  readonly figures?: readonly StudyFigure[];
  readonly table: StudyTable;
  readonly error?: string;
}

export interface StudyRun {
  readonly missionName: string;
  readonly results: readonly StudyAnalysisResult[];
}

export interface StudyProgress extends AnalysisProgress {
  readonly label: string;
}

export const DEFAULT_STUDY_DURATION_S = 86400;
const DEFAULT_STEP_S: Record<StudyAnalysis["kind"], number> = { contacts: 30, coverage: 120, sensorContacts: 30, network: 60, lighting: 300, controlLoop: 0, metric: 60 };

const hours = (seconds: number): string => `${(seconds / 3600).toFixed(2)} h`;
const minutes = (seconds: number): string => `${(seconds / 60).toFixed(1)} min`;
const percent = (fraction: number): string => `${(fraction * 100).toFixed(1)}%`;
const round = (value: number, digits = 3): number => Number(value.toFixed(digits));

export function analysisTitle(analysis: StudyAnalysis): string {
  if (analysis.name) return analysis.name;
  switch (analysis.kind) {
    case "contacts": return "Ground contacts";
    case "coverage": return "Coverage";
    case "sensorContacts": return "Sensor contacts";
    case "network": return `Route ${analysis.fromId} → ${analysis.toId}`;
    case "lighting": return "Station lighting";
    case "controlLoop": return "Control loop";
    case "metric": return `Formula: ${analysis.expression}`;
  }
}

/** The cases each analysis runs on: its own list, every case, or the base scenario. */
export function studyRunPlan(mission: Mission, caseIds?: readonly string[]): readonly { readonly analysis: StudyAnalysis; readonly item: ResolvedCase | null }[] {
  const cases = resolveStudyCases(mission.cases, mission.parameters).filter(item => !caseIds || caseIds.includes(item.id));
  const plan: { analysis: StudyAnalysis; item: ResolvedCase | null }[] = [];
  for (const analysis of mission.analyses ?? []) {
    const chosen = analysis.cases ? cases.filter(item => analysis.cases!.includes(item.id)) : cases;
    if (!mission.cases?.length) plan.push({ analysis, item: null });
    else for (const item of chosen) plan.push({ analysis, item });
  }
  return plan;
}

/**
 * Runs every analysis for every case of `base` (a scenario with no case applied).
 * Yields progress after each analysis-case pair; an analysis that fails reports its error
 * and the run continues.
 */
export interface StudyRunOptions {
  readonly caseIds?: readonly string[];
  /** Faster visibility for coverage analyses (the WASM kernel); the TypeScript reference without. */
  readonly coverageKernel?: CoverageVisibilityKernel;
}

export function* runStudy(base: Mission, options: StudyRunOptions = {}): Generator<StudyProgress, StudyRun, void> {
  const plan = studyRunPlan(base, options.caseIds);
  const results: StudyAnalysisResult[] = [];
  const variants = new Map<ResolvedCase, Mission>();
  for (const [index, { analysis, item }] of plan.entries()) {
    const title = analysisTitle(analysis);
    const caseName = item?.name ?? "Base scenario";
    yield { completed: index, total: plan.length, label: `${title} — ${caseName}` };
    try {
      let variant = item ? variants.get(item) : base;
      if (!variant) { variant = applyStudyCase(base, item!); variants.set(item!, variant); }
      results.push({ analysisId: analysis.id, kind: analysis.kind, title, caseId: item?.id ?? null, caseName, ...runAnalysis(variant, analysis, options.coverageKernel) });
    } catch (error) {
      results.push({ analysisId: analysis.id, kind: analysis.kind, title, caseId: item?.id ?? null, caseName, summary: [], table: { headers: [], rows: [] }, error: error instanceof Error ? error.message : String(error) });
    }
  }
  yield { completed: plan.length, total: plan.length, label: "Done" };
  return { missionName: base.name, results };
}

export function runStudyToCompletion(base: Mission, options: StudyRunOptions = {}): StudyRun {
  const run = runStudy(base, options);
  for (;;) {
    const next = run.next();
    if (next.done) return next.value;
  }
}

function window(mission: Mission, analysis: StudyAnalysis): { startUnixS: number; durationS: number; stepS: number } {
  const durationS = analysis.durationS ?? mission.study?.durationS ?? DEFAULT_STUDY_DURATION_S;
  return { startUnixS: mission.epochUnixS + (analysis.startOffsetS ?? 0), durationS, stepS: analysis.stepS ?? DEFAULT_STEP_S[analysis.kind] };
}

/** The coverage options a `coverage` analysis runs with, defaults filled in. */
function coverageAnalysisOptions(mission: Mission, analysis: Extract<StudyAnalysis, { kind: "coverage" }>): CoverageOptions {
  return {
    ...window(mission, analysis),
    latitudeMinRad: analysis.latitudeMinRad ?? -Math.PI / 2 + 0.01, latitudeMaxRad: analysis.latitudeMaxRad ?? Math.PI / 2 - 0.01,
    longitudeMinRad: analysis.longitudeMinRad ?? -Math.PI, longitudeMaxRad: analysis.longitudeMaxRad ?? Math.PI - 1e-6,
    gridStepRad: analysis.gridStepRad ?? 5 / RAD_TO_DEG, minimumElevationRad: analysis.minimumElevationRad ?? 10 / RAD_TO_DEG,
    useSensors: analysis.useSensors ?? false,
    ...(analysis.sweep !== undefined ? { sweep: analysis.sweep } : {}),
    ...(analysis.wholeCell !== undefined ? { wholeCell: analysis.wholeCell } : {}),
  };
}

function name(mission: Mission, id: string): string {
  return [...mission.satellites, ...mission.stations, ...(mission.movers ?? [])].find(asset => asset.id === id)?.name ?? id;
}

/** Longest stretch of [start, end] not covered by the (possibly overlapping) intervals. */
function longestGapS(startUnixS: number, endUnixS: number, intervals: readonly { startUnixS: number; endUnixS: number }[]): number {
  let cursor = startUnixS, longest = 0;
  for (const interval of [...intervals].sort((a, b) => a.startUnixS - b.startUnixS)) {
    longest = Math.max(longest, interval.startUnixS - cursor);
    cursor = Math.max(cursor, interval.endUnixS);
  }
  return Math.max(longest, endUnixS - cursor);
}

const figure = (label: string, value: number, unit = ""): StudyFigure => ({ label, value: Number.isFinite(value) ? value : null, unit });

/** The figures an analysis will report, in order, before it is run: what a sweep's formulas can use. */
export function analysisFigures(mission: Mission, analysis: StudyAnalysis): readonly Omit<StudyFigure, "value">[] {
  const list = (...pairs: readonly (readonly [string, string])[]) => pairs.map(([label, unit]) => ({ label, unit }));
  switch (analysis.kind) {
    case "contacts": return list(["Passes", ""], ["Total contact", "h"], ["Longest gap", "h"]);
    case "coverage": return list(["Time covered", "%"], ["Area seen", "%"], ["Mean revisit gap", "h"], ["Worst revisit gap", "h"]);
    case "sensorContacts": return list(["Windows", ""], ["Sensor time", "min"], ...analysis.targetIds.map(id => [`Longest gap, ${name(mission, id)}`, "h"] as const));
    case "network": return list(["Route available", "%"], ["Mean latency", "ms"], ["p95 latency", "ms"], ["Mean hops", ""], ["Longest outage", "min"], ["Worst link margin", "dB"]);
    case "lighting": return list(...(analysis.stationIds ?? mission.stations.map(item => item.id)).map(id => [`Daylight, ${name(mission, id)}`, "%"] as const));
    case "controlLoop": return list(...mission.controlLoop!.paths.map(path => [`Hold, ${commandPathName(path)}`, "%"] as const));
    case "metric": {
      const unit = analysis.unit ?? "";
      return list(["Minimum", unit], ["Maximum", unit], ["Mean", unit], ...(analysis.condition === undefined ? [] : [["Condition holds", "%"], ["Intervals", ""], ["Longest interval", "h"], ["Longest gap", "h"]] as const));
    }
  }
}

/** Runs one analysis on one scenario. */
export function runAnalysis(mission: Mission, analysis: StudyAnalysis, coverageKernel?: CoverageVisibilityKernel): Required<Pick<StudyAnalysisResult, "summary" | "figures" | "table">> {
  const span = window(mission, analysis);
  const endUnixS = span.startUnixS + span.durationS;
  switch (analysis.kind) {
    case "contacts": {
      const satellites = analysis.satelliteIds ? satelliteIdsOf(mission, analysis.satelliteIds) : mission.satellites.map(item => item.id);
      const stations = analysis.stationIds ?? mission.stations.map(item => item.id);
      const stepS = Math.max(span.stepS, span.durationS / 9990);
      const rows: StudyCell[][] = [];
      let passes = 0, total = 0, worstGap = 0;
      for (const satelliteId of satellites) {
        const all: { startUnixS: number; endUnixS: number }[] = [];
        for (const stationId of stations) {
          const windows = predictContacts(mission, satelliteId, stationId, { ...span, stepS });
          const sum = windows.reduce((acc, item) => acc + item.durationS, 0);
          passes += windows.length; total += sum; all.push(...windows);
          rows.push([name(mission, satelliteId), name(mission, stationId), windows.length, round(sum / 60, 1),
            windows.length ? round(sum / windows.length / 60, 1) : 0, round(longestGapS(span.startUnixS, endUnixS, windows) / 3600, 2),
            windows.length ? round(Math.max(...windows.map(item => item.maxElevationRad)) * RAD_TO_DEG, 1) : null]);
        }
        worstGap = Math.max(worstGap, longestGapS(span.startUnixS, endUnixS, all));
      }
      return {
        summary: [["Passes", String(passes)], ["Total contact", hours(total)], ["Longest gap with no station (worst satellite)", hours(worstGap)]],
        figures: [figure("Passes", passes), figure("Total contact", total / 3600, "h"), figure("Longest gap", worstGap / 3600, "h")],
        table: { headers: ["Satellite", "Station", "Passes", "Contact (min)", "Mean pass (min)", "Longest gap (h)", "Max elevation (deg)"], rows },
      };
    }
    case "coverage": {
      const run = analyzeCoverage(mission, coverageAnalysisOptions(mission, analysis), coverageKernel);
      let next = run.next();
      while (!next.done) next = run.next();
      const cells = next.value.cells;
      let weight = 0, covered = 0, seen = 0, gap = 0, worst = 0;
      for (const cell of cells) {
        const w = Math.cos(cell.latitudeRad);
        weight += w; covered += w * cell.coverageFraction; seen += cell.accessCount > 0 ? w : 0;
        gap += w * cell.maxGapS; worst = Math.max(worst, cell.maxGapS);
      }
      const bands = new Map<number, { n: number; fraction: number; gap: number }>();
      for (const cell of cells) {
        const band = Math.floor(cell.latitudeRad * RAD_TO_DEG / 15) * 15;
        const entry = bands.get(band) ?? { n: 0, fraction: 0, gap: 0 };
        entry.n += 1; entry.fraction += cell.coverageFraction; entry.gap = Math.max(entry.gap, cell.maxGapS);
        bands.set(band, entry);
      }
      return {
        summary: [["Time covered (area-weighted)", percent(weight ? covered / weight : 0)], ["Area seen at least once", percent(weight ? seen / weight : 0)],
          ["Mean revisit gap", hours(weight ? gap / weight : 0)], ["Worst revisit gap", hours(worst)], ["Grid cells", String(cells.length)]],
        figures: [figure("Time covered", weight ? covered / weight * 100 : 0, "%"), figure("Area seen", weight ? seen / weight * 100 : 0, "%"),
          figure("Mean revisit gap", (weight ? gap / weight : 0) / 3600, "h"), figure("Worst revisit gap", worst / 3600, "h")],
        table: { headers: ["Latitude band (deg)", "Cells", "Mean time covered (%)", "Worst gap (h)"],
          rows: [...bands.entries()].sort((a, b) => a[0] - b[0]).map(([band, entry]) => [`${band} to ${band + 15}`, entry.n, round(entry.fraction / entry.n * 100, 1), round(entry.gap / 3600, 2)]) },
      };
    }
    case "sensorContacts": {
      const kind = (id: string): ContactTargetRef["kind"] => mission.satellites.some(item => item.id === id) ? "satellite" : mission.stations.some(item => item.id === id) ? "station" : "mover";
      const run = findSensorContacts(mission, satelliteIdsOf(mission, analysis.observerIds), analysis.targetIds.map(id => ({ kind: kind(id), id })), span);
      let next = run.next();
      while (!next.done) next = run.next();
      // Revisit is a property of each target over the whole constellation, so group by target.
      const byTarget = new Map(analysis.targetIds.map(id => [id, { windows: [] as { startUnixS: number; endUnixS: number; durationS: number }[], observers: new Set<string>() }]));
      for (const item of next.value.windows) {
        const entry = byTarget.get(item.targetId);
        if (!entry) continue;
        entry.windows.push(item); entry.observers.add(item.observerId);
      }
      const total = next.value.windows.reduce((sum, item) => sum + item.durationS, 0);
      const gaps = [...byTarget].map(([id, entry]) => [id, longestGapS(span.startUnixS, endUnixS, entry.windows)] as const);
      return {
        summary: [["Windows", String(next.value.windows.length)], ["Total sensor time", minutes(total)],
          ...gaps.map(([id, gap]) => [`Longest gap, ${name(mission, id)}`, hours(gap)] as const)],
        figures: [figure("Windows", next.value.windows.length), figure("Sensor time", total / 60, "min"),
          ...gaps.map(([id, gap]) => figure(`Longest gap, ${name(mission, id)}`, gap / 3600, "h"))],
        table: { headers: ["Target", "Windows", "Total (min)", "Mean revisit (h)", "Longest gap (h)", "Observers"],
          rows: [...byTarget].map(([id, entry]) => [name(mission, id), entry.windows.length, round(entry.windows.reduce((sum, item) => sum + item.durationS, 0) / 60, 2),
            entry.windows.length ? round(span.durationS / (entry.windows.length + 1) / 3600, 2) : null, round(longestGapS(span.startUnixS, endUnixS, entry.windows) / 3600, 2), entry.observers.size]) },
      };
    }
    case "network": {
      const cache: LiveTopologyCache = new Map();
      const filter = { showIsl: true, showDownlinks: true, showMovers: true };
      const latencies: number[] = [];
      let samples = 0, connected = 0, hops = 0, outage = 0, longestOutage = 0, margins: number[] = [];
      const outages: StudyCell[][] = [];
      let outageStart: number | null = null;
      const steps = Math.max(1, Math.round(span.durationS / span.stepS));
      for (let i = 0; i <= steps; i += 1) {
        const t = span.startUnixS + (span.durationS * i) / steps;
        const edges = liveNetworkEdges(mission, simulateMission(mission, t), cache, filter);
        const route = routeNetwork(edges, analysis.fromId, analysis.toId);
        samples += 1;
        if (route) {
          connected += 1; latencies.push(route.latencyS); hops += route.edgeCount;
          for (let k = 0; k + 1 < route.nodeIds.length; k += 1) {
            const budget = linkBudget(mission, route.nodeIds[k]!, route.nodeIds[k + 1]!, edges.find(edge => (edge.fromId === route.nodeIds[k] && edge.toId === route.nodeIds[k + 1]) || (edge.toId === route.nodeIds[k] && edge.fromId === route.nodeIds[k + 1]))?.rangeM ?? 0);
            if (budget) margins.push(budget.marginDb);
          }
          if (outageStart !== null) { outages.push([new Date(outageStart * 1000).toISOString(), round((t - outageStart) / 60, 1)]); outageStart = null; }
          outage = 0;
        } else {
          if (outageStart === null) outageStart = t;
          outage += span.durationS / steps;
          longestOutage = Math.max(longestOutage, outage);
        }
      }
      if (outageStart !== null) outages.push([new Date(outageStart * 1000).toISOString(), round((endUnixS - outageStart) / 60, 1)]);
      latencies.sort((a, b) => a - b);
      const p95 = latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))]! : NaN;
      margins = margins.sort((a, b) => a - b);
      return {
        summary: [
          [`Route ${name(mission, analysis.fromId)} → ${name(mission, analysis.toId)} available`, percent(connected / samples)],
          ["Latency mean / p95 / max", latencies.length ? `${(latencies.reduce((a, b) => a + b, 0) / latencies.length * 1000).toFixed(1)} / ${(p95 * 1000).toFixed(1)} / ${(latencies.at(-1)! * 1000).toFixed(1)} ms` : "no route"],
          ["Mean hops", connected ? (hops / connected).toFixed(2) : "—"],
          ["Longest outage", minutes(longestOutage)],
          ...(margins.length ? [["Worst link margin on route", `${margins[0]!.toFixed(1)} dB`] as const] : []),
        ],
        figures: [figure("Route available", connected / samples * 100, "%"), figure("Mean latency", latencies.reduce((a, b) => a + b, 0) / latencies.length * 1000, "ms"),
          figure("p95 latency", p95 * 1000, "ms"), figure("Mean hops", hops / connected), figure("Longest outage", longestOutage / 60, "min"),
          ...(margins.length ? [figure("Worst link margin", margins[0]!, "dB")] : [])],
        table: { headers: ["Outage start (UTC)", "Duration (min)"], rows: outages },
      };
    }
    case "lighting": {
      const stations = (analysis.stationIds ?? mission.stations.map(item => item.id)).map(id => mission.stations.find(item => item.id === id)!);
      const steps = Math.max(1, Math.round(span.durationS / span.stepS));
      const rows = stations.map(station => {
        let daylight = 0, transitions = 0, previous: boolean | null = null;
        for (let i = 0; i <= steps; i += 1) {
          const lit = stationLighting(station.position, span.startUnixS + (span.durationS * i) / steps).daylight;
          daylight += lit ? 1 : 0;
          if (previous !== null && previous !== lit) transitions += 1;
          previous = lit;
        }
        return [station.name, round(daylight / (steps + 1) * 100, 1), transitions] as StudyCell[];
      });
      return { summary: [["Stations", String(stations.length)]], figures: rows.map(row => figure(`Daylight, ${row[0]}`, Number(row[1]), "%")), table: { headers: ["Station", "Daylight (%)", "Sunrises + sunsets"], rows } };
    }
    case "metric": return runMetric(mission, analysis, span);
    case "controlLoop": {
      const comparison = compareControlLoop(mission, mission.controlLoop!);
      const rows: StudyCell[][] = comparison.results.map(result => [result.pathName, round(result.meanHoldFraction * 100, 1), round(result.pathAvailability * 100, 1), round(result.sensingAvailability * 100, 1), round(result.p95LatencyS, 1), round(result.maxLatencyS, 1)]);
      const chosen = comparison.results.find(result => result.pathId === comparison.pathId)!;
      return {
        summary: [
          [`Hold, ${chosen.pathName}`, percent(chosen.meanHoldFraction)],
          ...comparison.results.filter(result => result !== chosen).map(result => [`Hold, ${result.pathName}`, percent(result.meanHoldFraction)] as const),
          ["Ground time", mission.controlLoop!.groundWindows?.length ? "scheduled windows" : "whenever a station sees the satellite"],
        ],
        figures: comparison.results.map(result => figure(`Hold, ${result.pathName}`, result.meanHoldFraction * 100, "%")),
        table: { headers: ["Command path", "Hold (%)", "Path open (%)", "Target seen (%)", "Latency p95 (s)", "Latency max (s)"], rows },
      };
    }
  }
}

/** The whole run as plain text: study prose, then each analysis with a cross-case summary. */
export function studyReportText(mission: Mission, run: StudyRun): string {
  const lines: string[] = [mission.name, "=".repeat(Math.min(80, mission.name.length))];
  const study = mission.study;
  if (study?.summary) lines.push("", study.summary);
  if (study?.objective) lines.push("", `Objective: ${study.objective}`);
  for (const [label, list] of [["Questions", study?.questions], ["Assumptions", study?.assumptions], ["Limitations", study?.limitations]] as const) {
    if (list?.length) lines.push("", `${label}:`, ...list.map(item => `  - ${item}`));
  }
  const analyses = mission.analyses ?? [];
  for (const analysis of analyses) {
    const results = run.results.filter(result => result.analysisId === analysis.id);
    if (!results.length) continue;
    lines.push("", analysisTitle(analysis), "-".repeat(analysisTitle(analysis).length));
    if (analysis.notes) lines.push(analysis.notes);
    const labels = [...new Set(results.flatMap(result => result.summary.map(([label]) => label)))];
    if (results.length > 1 && labels.length) {
      const width = Math.max(...labels.map(label => label.length)) + 2;
      const cell = (result: StudyAnalysisResult, label: string): string => result.error ? "error" : result.summary.find(([key]) => key === label)?.[1] ?? "—";
      // Each case column is as wide as its longest figure, with two spaces between columns.
      const columns = results.map(result => Math.max(Math.min(22, result.caseName.length), ...labels.map(label => cell(result, label).length)) + 2);
      lines.push("".padEnd(width) + results.map((result, index) => result.caseName.slice(0, 22).padEnd(columns[index]!)).join(""));
      for (const label of labels) lines.push(label.padEnd(width) + results.map((result, index) => cell(result, label).padEnd(columns[index]!)).join(""));
    }
    for (const result of results) {
      lines.push("", `[${result.caseName}]`);
      if (result.error) { lines.push(`  Failed: ${result.error}`); continue; }
      if (results.length === 1) for (const [label, value] of result.summary) lines.push(`  ${label}: ${value}`);
      if (result.table.rows.length) {
        const widths = result.table.headers.map((header, column) => Math.max(header.length, ...result.table.rows.map(row => String(row[column] ?? "—").length)));
        lines.push("  " + result.table.headers.map((header, column) => header.padEnd(widths[column]!)).join("  "));
        for (const row of result.table.rows) lines.push("  " + row.map((cell, column) => String(cell ?? "—").padEnd(widths[column]!)).join("  "));
      }
    }
  }
  return lines.join("\n");
}

/** One CSV of every result row, tagged with its analysis and case. */
export function studyReportCsv(run: StudyRun): string {
  const quote = (cell: StudyCell): string => {
    const value = cell === null ? "" : String(cell);
    return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  };
  const lines = ["analysis_id,case_id,case_name,kind,metric,value"];
  for (const result of run.results) {
    for (const [label, value] of result.summary) lines.push([result.analysisId, result.caseId ?? "", result.caseName, result.kind, label, value].map(quote).join(","));
    for (const row of result.table.rows) lines.push([result.analysisId, result.caseId ?? "", result.caseName, result.kind, "row", result.table.headers.map((header, column) => `${header}=${row[column] ?? ""}`).join("; ")].map(quote).join(","));
  }
  return lines.join("\n");
}
