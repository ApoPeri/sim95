#!/usr/bin/env node
// The sim95 command. Each subcommand lives in its own file next to this one.
import { readFileSync } from "node:fs";
import { docsCommand } from "./docs.ts";
import { newCommand } from "./new.ts";
import { packageRoot } from "./paths.ts";
import { runCommand } from "./run.ts";
import { serveCommand } from "./serve.ts";
import { siteCommand } from "./site.ts";
import { sweepCommand } from "./sweep.ts";
import { validateCommand } from "./validate.ts";

const HELP = `sim95: write, check, run and embed orbit scenarios

  sim95 new <file.json> [--from blank|rocket|comms|imaging|lunar]
                                  start a scenario (small and valid, or a worked example)
  sim95 validate <file.json> ... [--json]
                                  check shape, simulator rules and a dry run; says what to fix
  sim95 run <file.json> [--case id,...] [--csv out.csv]
                                  run the scenario's analyses for every case; print the report
  sim95 sweep <file.json> [--csv runs.csv] [--top 10]
                                  run the scenario's parameter sweep; print the best runs
  sim95 serve [folder] [--port 4195]
                                  preview a website folder with the simulator at /sim95/
  sim95 site <website-folder>     copy the simulator into <website-folder>/sim95/ to deploy
  sim95 docs                      where the guides, schema and examples are, and a prompt for an AI assistant
  sim95 --version`;

const [command, ...args] = process.argv.slice(2);
const commands: Record<string, (args: readonly string[]) => number> = {
  new: newCommand, validate: validateCommand, run: runCommand, sweep: sweepCommand, serve: serveCommand, site: siteCommand, docs: docsCommand,
};
if (command === "--version" || command === "-v") {
  console.log((JSON.parse(readFileSync(`${packageRoot}package.json`, "utf8")) as { version: string }).version);
} else if (!command || command === "help" || command === "--help" || command === "-h") {
  console.log(HELP);
} else if (commands[command]) {
  try { process.exitCode = commands[command](args); } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else {
  console.error(`Unknown command "${command}".\n\n${HELP}`);
  process.exitCode = 2;
}
