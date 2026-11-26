// sim95 run <scenario.json> [--case id[,id]] [--csv results.csv]
// Runs a scenario file's declared analyses for every case and prints the study report.
import { readFileSync, writeFileSync } from "node:fs";
import { parseMission } from "../core/scenario/mission.ts";
import { runStudy, studyReportCsv, studyReportText } from "../core/study/study-runner.ts";
import { studyBase } from "../core/study/study.ts";

export function runCommand(args: readonly string[]): number {
  const option = (name: string): string | undefined => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const file = args.find((arg, index) => !arg.startsWith("--") && !args[index - 1]?.startsWith("--"));
  if (!file) {
    console.error("Usage: sim95 run <scenario.json> [--case id[,id]] [--csv results.csv]");
    return 2;
  }
  const mission = studyBase(parseMission(readFileSync(file, "utf8")));
  if (!mission.analyses?.length) {
    console.error(`${file} declares no analyses; add an "analyses" list to the scenario.`);
    return 1;
  }
  const caseIds = option("--case")?.split(",");
  const run = runStudy(mission, caseIds ? { caseIds } : {});
  let next = run.next();
  while (!next.done) {
    if (next.value.completed < next.value.total) process.stderr.write(`[${next.value.completed + 1}/${next.value.total}] ${next.value.label}\n`);
    next = run.next();
  }
  console.log(studyReportText(mission, next.value));
  const csv = option("--csv");
  if (csv) { writeFileSync(csv, studyReportCsv(next.value)); process.stderr.write(`Wrote ${csv}\n`); }
  return next.value.results.some(result => result.error) ? 1 : 0;
}
