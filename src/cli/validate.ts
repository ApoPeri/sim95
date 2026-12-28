// sim95 validate <scenario.json> [...] [--json]
//
// 1. Shape, against the scenario schema: every wrong type, missing field and unknown field at
//    once, with its path (satellites[sat-1].orbit.eccentricity).
// 2. The simulator's own validation, the same as opening the file in the app: ranges,
//    references between objects, physics limits, every study case.
// 3. A dry run: every object is propagated at the epoch and at the end of the study window.
//
// Returns 0 when every file is valid (unknown fields are warnings), 1 otherwise. With --json it
// prints one JSON object per file, for tools and models that read the result.
import { readFileSync } from "node:fs";
import { parseMission, simulateMission } from "../core/scenario/mission.ts";
import { checkSchema } from "../core/scenario/schema-check.ts";
import { megaconstellationTotal } from "../core/propagation/megaconstellation.ts";
import { resolveStudyCases } from "../core/study/study.ts";
import { planSweep } from "../core/study/sweep-plan.ts";
import { DEFAULT_STUDY_DURATION_S } from "../core/study/study-runner.ts";
import { schemaPath } from "./paths.ts";

export interface ValidationReport { file: string; valid: boolean; errors: string[]; warnings: string[]; summary?: string }

export function validateScenarioText(file: string, text: string): ValidationReport {
  const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as Record<string, unknown>;
  const report: ValidationReport = { file, valid: false, errors: [], warnings: [] };
  let data: unknown;
  try { data = JSON.parse(text); } catch (error) { report.errors.push(`not valid JSON: ${(error as Error).message}`); }
  if (data !== undefined) {
    for (const problem of checkSchema(data, schema)) (problem.severity === "unknown" ? report.warnings : report.errors).push(`${problem.path}: ${problem.message}`);
    // Shape errors would only be restated, less precisely, by the simulator's validation.
    if (report.errors.length === 0) {
      try {
        const mission = parseMission(text);
        const end = mission.epochUnixS + (mission.study?.durationS ?? DEFAULT_STUDY_DURATION_S);
        simulateMission(mission, mission.epochUnixS);
        simulateMission(mission, end);
        const cases = resolveStudyCases(mission.cases, mission.parameters);
        if (mission.sweep) try { planSweep(mission, mission.sweep); } catch (error) { throw new RangeError(`sweep: ${(error as Error).message}`); }
        report.summary = [
          `${mission.satellites.length} satellites`, `${mission.stations.length} ground sites`, `${mission.movers.length} movers`,
          `${mission.satellites.filter(item => item.ephemeris).length} from ephemeris`,
          ...(megaconstellationTotal(mission) ? [`${megaconstellationTotal(mission).toLocaleString("en-US")} as points`] : []),
          `${cases.length} cases`, `${mission.analyses?.length ?? 0} analyses`, `${mission.events?.length ?? 0} events`,
        ].join(", ");
      } catch (error) { report.errors.push((error as Error).message); }
    }
  }
  report.valid = report.errors.length === 0;
  return report;
}

export function validateCommand(args: readonly string[]): number {
  const json = args.includes("--json");
  const files = args.filter(arg => !arg.startsWith("--"));
  if (files.length === 0) {
    console.error("Usage: sim95 validate <scenario.json> [...] [--json]");
    return 2;
  }
  let failed = false;
  for (const file of files) {
    let report: ValidationReport;
    try { report = validateScenarioText(file, readFileSync(file, "utf8")); } catch (error) {
      report = { file, valid: false, errors: [`cannot read: ${(error as Error).message}`], warnings: [] };
    }
    failed ||= !report.valid;
    if (json) { console.log(JSON.stringify(report)); continue; }
    console.log(`${report.valid ? "✓" : "✗"} ${file}${report.summary ? `  (${report.summary})` : ""}`);
    for (const error of report.errors) console.log(`  error    ${error}`);
    for (const warning of report.warnings) console.log(`  warning  ${warning}`);
  }
  return failed ? 1 : 0;
}
