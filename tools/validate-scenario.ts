// Checks scenario files and says exactly what to fix. The same as `sim95 validate`; see
// src/cli/validate.ts.
//   node tools/validate-scenario.ts examples/my-scenario.json [more.json ...] [--json]
import { validateCommand } from "../src/cli/validate.ts";

process.exitCode = validateCommand(process.argv.slice(2));
