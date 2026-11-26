// sim95 docs: where the authoring guide, schema and examples are, and a prompt that points an AI
// assistant at them.
import { relative } from "node:path";
import { EXAMPLES } from "./new.ts";
import { docsDir, examplesDir, schemaPath } from "./paths.ts";

export function docsCommand(): number {
  const here = (path: string) => relative(process.cwd(), path) || path;
  console.log(`Authoring guide   ${here(`${docsDir}authoring.md`)}
Embedding guide   ${here(`${docsDir}embedding.md`)}
Studies guide     ${here(`${docsDir}studies.md`)}
Schema            ${here(schemaPath)}
Examples          ${Object.values(EXAMPLES).map(file => here(`${examplesDir}${file}`)).join("\n                  ")}

To have an assistant write a scenario, give it something like:

  Read ${here(`${docsDir}authoring.md`)} and ${here(schemaPath)}. Write
  my-scenario.json: <describe the mission, what to compare, and the questions to answer>.
  Run "npx sim95 validate my-scenario.json" and fix everything it reports, then embed it in
  index.html following ${here(`${docsDir}embedding.md`)} and preview with "npx sim95 serve".`);
  return 0;
}
