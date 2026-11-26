// Runs a scenario file's declared analyses for every case and prints the study report. The same
// as `sim95 run`; see src/cli/run.ts.
//   node tools/run-study.ts examples/my-study.json [--case id[,id]] [--csv results.csv]
import { runCommand } from "../src/cli/run.ts";

process.exitCode = runCommand(process.argv.slice(2));
