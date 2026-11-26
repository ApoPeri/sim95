// Where the package's own files are, whether this runs from src/cli (the repo) or lib/cli (the
// installed package): both sit two levels below the package root.
import { fileURLToPath } from "node:url";

export const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
export const schemaPath = `${packageRoot}schema/scenario.schema.json`;
/** The built simulator: a static site (npm run build). */
export const appDir = `${packageRoot}dist/`;
export const docsDir = `${packageRoot}docs/`;
export const examplesDir = `${packageRoot}examples/`;
