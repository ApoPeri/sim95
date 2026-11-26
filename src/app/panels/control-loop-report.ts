import type { ControlLoopComparison, ControlLoopResult } from "../../core/maneuvers/control-loop.ts";
import type { Mission } from "../../core/types.ts";
import type { ChartSpec, Strip } from "./strip-chart.ts";

type CsvCell = string | number | boolean | null;

export interface ControlLoopReport {
  readonly title: string;
  readonly body: string;
  readonly summary: string;
  readonly headers: readonly string[];
  readonly rows: readonly (readonly CsvCell[])[];
}

const FOLLOWER_COLORS = ["#4ec9ff", "#7ee081", "#c792ea", "#ffb86c", "#ff79c6", "#f1fa8c", "#8be9fd", "#bd93f9"];
const percent = (value: number): string => `${(100 * value).toFixed(1)}%`;
const seconds = (value: number): string => Number.isFinite(value) ? `${value.toFixed(0)} s` : "—";
const minutes = (value: number): string => `${(value / 60).toFixed(0)} min`;

function variantLabel(result: ControlLoopResult): string {
  return `${result.pathName}, ${result.continuousGround ? "continuous ground time" : "scheduled ground time"}, ${result.processingS} s processing`;
}

/** Text report, a one-line summary for the panel, and CSV rows (one per path variant and follower). */
export function controlLoopReport(mission: Mission, comparison: ControlLoopComparison): ControlLoopReport {
  const config = mission.controlLoop!;
  const { results, sweep } = comparison;
  const chosen = results.find(result => result.pathId === comparison.pathId) ?? results[0]!;
  const windows = config.groundWindows ?? [];
  const lines: string[] = [];
  lines.push(`Scenario: ${mission.name} (represents ${chosen.pathName})`);
  lines.push(`${config.followerIds.length} followers on one target over ${(config.durationS / 3600).toFixed(1)} h; ${config.targetBurns.length} target burns; hold = within ${(config.holdRangeM / 1000).toFixed(1)} km.`);
  lines.push(`Max follower acceleration ${(config.maxAccelerationMps2 * 1000).toFixed(1)} mm/s²; measurement every ${config.measurementIntervalS} s.`);
  if (windows.length) lines.push(`Ground time scheduled for ${(windows.reduce((sum, window) => sum + window.endOffsetS - window.startOffsetS, 0) / 3600).toFixed(1)} h of ${(config.durationS / 3600).toFixed(1)} h.`);
  lines.push("");
  const width = Math.max(12, ...results.map(result => result.pathName.length)) + 2;
  lines.push(`${"Command path".padEnd(width)}   Hold  Path open  Target seen  Latency p95 / max`);
  for (const result of results) {
    lines.push(`${result.pathName.padEnd(width)}${percent(result.meanHoldFraction).padStart(7)}  ${percent(result.pathAvailability).padStart(9)}  ${percent(result.sensingAvailability).padStart(11)}  ${seconds(result.p95LatencyS)} / ${seconds(result.maxLatencyS)}`);
    for (const follower of result.followers) {
      lines.push(`    ${follower.name}: hold ${percent(follower.holdFraction)}, ${follower.holdLosses} losses, longest gap ${minutes(follower.longestGapS)}, max range ${(follower.maxRangeAfterHoldM / 1000).toFixed(1)} km, Δv ${follower.deltaVMps.toFixed(1)} m/s, coasting ${percent(follower.coastFraction)}`);
    }
  }
  if (sweep.length) {
    const swept = results.find(result => result.pathId === sweep[0]!.pathId)!;
    lines.push("");
    lines.push(`${swept.pathName} sensitivity:`);
    for (const result of sweep) lines.push(`    ${variantLabel(result)}: hold ${percent(result.meanHoldFraction)}, latency p95 ${seconds(result.p95LatencyS)}`);
    const continuous = sweep.find(result => result.continuousGround && result.processingS === swept.processingS);
    if (continuous) lines.push(`    With continuous ground time it holds ${percent(continuous.meanHoldFraction)} against ${percent(swept.meanHoldFraction)} with the windows: ${(100 * (continuous.meanHoldFraction - swept.meanHoldFraction)).toFixed(1)} points come from gaps in ground time.`);
  }
  lines.push("");
  lines.push("Model: Earth, Moon and Sun point masses; exact measurements (no sensor noise); the deciding node knows the followers' states; the same saturation-aware guidance on every path, with its gain set by that path's loop delay. The 3D view shows the scenario's ballistic orbits; target burns and follower thrust exist only in this analysis.");

  const headers = ["path_id", "path_name", "continuous_ground", "processing_s", "follower_id", "follower_name", "hold_fraction", "hold_losses", "longest_gap_s", "first_hold_s", "max_range_after_hold_m", "final_range_m", "delta_v_mps", "coast_fraction", "mean_command_age_s", "max_command_age_s", "path_availability", "sensing_availability", "mean_latency_s", "p95_latency_s", "velocity_gain_per_s"];
  const rows: CsvCell[][] = [];
  for (const result of [...results, ...sweep]) {
    for (const follower of result.followers) {
      rows.push([result.pathId, result.pathName, result.continuousGround, result.processingS, follower.id, follower.name, follower.holdFraction, follower.holdLosses, follower.longestGapS, follower.firstHoldS,
        follower.maxRangeAfterHoldM, follower.finalRangeM, follower.deltaVMps, follower.coastFraction, Number.isFinite(follower.meanCommandAgeS) ? follower.meanCommandAgeS : null, follower.maxCommandAgeS,
        result.pathAvailability, result.sensingAvailability, Number.isFinite(result.meanLatencyS) ? result.meanLatencyS : null, Number.isFinite(result.p95LatencyS) ? result.p95LatencyS : null, result.velocityGainPerS]);
    }
  }
  const summary = `Hold: ${results.map(result => `${result.pathName} ${percent(result.meanHoldFraction)}`).join(" · ")}`;
  return { title: "Control Loop", body: lines.join("\n"), summary, headers, rows };
}

/** One strip per command path: each follower's range to the target, with the hold limit. */
export function controlLoopChartSpec(mission: Mission, comparison: ControlLoopComparison, nowUnixS: number): ChartSpec {
  const config = mission.controlLoop!;
  const first = comparison.results[0]!;
  const satellites = new Map(mission.satellites.map(satellite => [satellite.id, satellite]));
  const strips: Strip[] = comparison.results.map(result => ({
    label: `${result.pathName} — hold ${percent(result.meanHoldFraction)}`,
    format: value => `${value.toFixed(1)} km`,
    floor: 0,
    include: [0, config.holdRangeM / 1000],
    thresholds: [{ value: config.holdRangeM / 1000, color: "#ff5c5c", label: "hold" }],
    series: config.followerIds.map((id, index) => ({
      label: satellites.get(id)?.name ?? id,
      color: satellites.get(id)?.color ?? FOLLOWER_COLORS[index % FOLLOWER_COLORS.length]!,
      points: result.series.timesUnixS.map((t, k) => [t, result.series.rangeM[index]![k]! / 1000] as const),
    })),
  }));
  return {
    title: `Follower range to target — ${mission.name}`,
    from: first.startUnixS,
    to: first.startUnixS + first.durationS,
    now: nowUnixS,
    strips,
    bands: (config.groundWindows ?? []).map(window => ({ from: first.startUnixS + window.startOffsetS, to: first.startUnixS + window.endOffsetS, color: "rgba(255, 209, 102, 0.18)", label: "ground time" })),
    markers: first.targetBurnTimesUnixS.map(timeUnixS => ({ timeUnixS, color: "#ff5c5c", label: "target burn" })),
  };
}
