// Run by `npm pack` (prepack), before and after the build: the package must be built without the
// private scenarios and carry everything its entry points need.
//   node tools/check-package.ts --before    refuse to pack a private build
//   node tools/check-package.ts             check the built files
import { existsSync, readdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const fail = (message: string): never => { console.error(`check-package: ${message}`); process.exit(1); };

if (process.argv.includes("--before")) {
  if (process.env.SIM95_PRIVATE) fail("SIM95_PRIVATE is set; private scenarios must not be packed. Unset it and pack again.");
} else {
  const privateFiles = readdirSync(new URL("dist/scenarios/", root)).filter(file => /^private-/.test(file));
  if (privateFiles.length) fail(`dist/scenarios holds private scenarios: ${privateFiles.join(", ")}`);
  for (const file of ["lib/core/index.js", "lib/core/index.d.ts", "lib/cli/sim95.js", "dist/index.html", "dist/sim95-embed.js", "schema/scenario.schema.json"]) {
    if (!existsSync(new URL(file, root))) fail(`${file} is missing`);
  }
  console.log("check-package: ok");
}
