// sim95 sweep <scenario.json> [--csv runs.csv] [--top 10]
// Runs the scenario's own parameter sweep and prints the best runs.
import { readFileSync, writeFileSync } from "node:fs";
import { parseMission } from "../core/scenario/mission.ts";
import { judgeSweep, planSweep, sweepPlanCsv } from "../core/study/sweep-plan.ts";
import { runSweepPoint, type SweepRun } from "../core/study/sweep.ts";

export function sweepCommand(args: readonly string[]): number {
  const option = (name: string): string | undefined => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const file = args.find((arg, index) => !arg.startsWith("--") && !args[index - 1]?.startsWith("--"));
  const top = Number(option("--top") ?? 10);
  if (!file || !Number.isInteger(top) || top < 1) {
    console.error("Usage: sim95 sweep <scenario.json> [--csv runs.csv] [--top 10]");
    return 2;
  }
  const mission = parseMission(readFileSync(file, "utf8")), setup = mission.sweep;
  if (!setup) {
    console.error(`${file} has no sweep; add a "sweep" block to the scenario, or save one from Analysis > Parameter Sweep.`);
    return 1;
  }
  const plan = planSweep(mission, setup), runs: SweepRun[] = [];
  for (const [index, point] of plan.points.entries()) {
    if (index % 10 === 0) process.stderr.write(`[${index + 1}/${plan.points.length}]\n`);
    runs.push(runSweepPoint(mission, plan.axes, plan.analyses, index, undefined, point));
  }
  const verdicts = judgeSweep(plan, setup, runs), good = runs.filter(run => verdicts.get(run.index)!.meets), failed = runs.filter(run => run.error);
  const scored = Boolean(setup.objectives?.length), score = (run: SweepRun): number => verdicts.get(run.index)!.score ?? -1;
  console.log(`${mission.name}: ${runs.length} runs${plan.ruledOut ? `, ${plan.ruledOut} ruled out before running` : ""}, ${good.length} meet the constraints${failed.length ? `, ${failed.length} failed (${failed[0]!.error})` : ""}`);
  const rows = [["Run", ...plan.axes.map(axis => axis.name!), ...(setup.values ?? []).map(item => item.name), ...(setup.objectives ?? []).map(item => `${item.goal} ${item.of}`), ...(scored ? ["Score", "Pareto"] : [])]];
  const short = (value: number | null): string => value === null ? "none" : String(Number(value.toPrecision(6)));
  for (const run of (scored ? [...good].sort((a, b) => score(b) - score(a)) : good).slice(0, top)) {
    const verdict = verdicts.get(run.index)!;
    rows.push([String(run.index + 1), ...run.inputs.map(short), ...[...verdict.values.values()].map(short), ...verdict.objectives.map(short), ...(scored ? [verdict.score?.toFixed(1) ?? "none", verdict.pareto ? "yes" : ""] : [])]);
  }
  const widths = rows[0]!.map((_, k) => Math.max(...rows.map(row => row[k]!.length)));
  if (rows.length > 1) console.log(rows.map(row => row.map((cell, k) => cell.padEnd(widths[k]!)).join("  ").trimEnd()).join("\n"));
  const csv = option("--csv");
  if (csv) { writeFileSync(csv, sweepPlanCsv(plan, setup, runs)); process.stderr.write(`Wrote ${csv}\n`); }
  return runs.every(run => run.error) ? 1 : 0;
}
