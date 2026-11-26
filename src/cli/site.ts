// sim95 site <website-folder> [--force]
//
// Copies the built simulator into <website-folder>/sim95/, so any static site (Netlify, GitHub
// Pages, S3, a plain web server) can embed scenarios with
//   <script src="sim95/sim95-embed.js"></script>
//   <div data-sim95-scenario="my-scenario.json"></div>
// Run it again after upgrading the package to replace the copy. A sim95/ folder that this command
// did not write is left alone unless --force is given.
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { appDir, packageRoot } from "./paths.ts";

const MARKER = ".sim95-site";

export function siteCommand(args: readonly string[]): number {
  const target = args.find(arg => !arg.startsWith("--"));
  if (!target) {
    console.error("Usage: sim95 site <website-folder> [--force]");
    return 2;
  }
  if (!existsSync(join(appDir, "index.html"))) {
    console.error(`The simulator is not built at ${appDir}. In the sim95 repository, run npm run build.`);
    return 1;
  }
  const out = join(resolve(target), "sim95");
  if (existsSync(out) && !existsSync(join(out, MARKER)) && !args.includes("--force")) {
    console.error(`${out} already exists and was not written by sim95 site; pass --force to replace it.`);
    return 1;
  }
  const version = (JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version: string }).version;
  rmSync(out, { recursive: true, force: true });
  // The worked demo article is for the repository, not for someone else's site.
  cpSync(appDir, out, { recursive: true, filter: source => !source.startsWith(join(appDir, "embed-demo")) });
  writeFileSync(join(out, MARKER), `sim95 ${version}\n`);
  console.log(`Copied the simulator (sim95 ${version}) to ${out}`);
  console.log("Embed a scenario from any page in that site:");
  console.log('  <script src="sim95/sim95-embed.js"></script>');
  console.log('  <div data-sim95-scenario="my-scenario.json" data-height="520"></div>');
  console.log("Paths are relative to the page; preview with: npx sim95 serve " + target);
  return 0;
}
