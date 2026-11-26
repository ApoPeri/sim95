import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { classicTemplate } from "./src/app/classic-template.ts";

const originalLayout = fileURLToPath(new URL("./app/layout.html", import.meta.url));
const tutorialIcon = fileURLToPath(new URL("./app/public/textures/earthy.png", import.meta.url));
const examplesDir = fileURLToPath(new URL("./examples/", import.meta.url));

/** Private study files: listed while developing, never written into a build unless SIM95_PRIVATE=1. */
const PRIVATE_SCENARIO = /^private-.*\.json$/;
const LIBRARY_ID = "virtual:scenario-library";

/**
 * The scenario files in examples/: the Scenarios menu (virtual:scenario-library) and plain
 * files at scenarios/<name>.json, so a page can open one with ?scenario=scenarios/<name>.json.
 */
function scenarioFiles(): Plugin {
  let includePrivate = false;
  const files = (): string[] => readdirSync(examplesDir)
    .filter(file => file.endsWith(".json") && (includePrivate || !PRIVATE_SCENARIO.test(file)))
    .sort();
  return {
    name: "scenario-files",
    configResolved(config) { includePrivate = config.command === "serve" || process.env.SIM95_PRIVATE === "1"; },
    resolveId(id) { return id === LIBRARY_ID ? `\0${LIBRARY_ID}` : undefined; },
    load(id) {
      if (id !== `\0${LIBRARY_ID}`) return undefined;
      const entries = files().map(file => {
        this.addWatchFile(examplesDir + file);
        return [file, readFileSync(examplesDir + file, "utf8")];
      });
      return `export default ${JSON.stringify(Object.fromEntries(entries))};`;
    },
    configureServer(server) {
      server.watcher.add(examplesDir);
      server.middlewares.use((request, response, next) => {
        const match = /^\/scenarios\/([\w.-]+\.json)(?:\?.*)?$/.exec(request.url ?? "");
        if (!match || !files().includes(match[1]!)) { next(); return; }
        response.setHeader("Content-Type", "application/json");
        response.end(readFileSync(examplesDir + match[1], "utf8"));
      });
    },
    generateBundle() {
      for (const file of files()) this.emitFile({ type: "asset", fileName: `scenarios/${file}`, source: readFileSync(examplesDir + file, "utf8") });
    },
  };
}

export default defineConfig({
  plugins: [{
    name: "original-interface",
    transformIndexHtml: {
      order: "pre",
      async handler() { return classicTemplate(await readFile(originalLayout, "utf8"), { hasTutorialIcon: existsSync(tutorialIcon) }); },
    },
    configureServer(server) { server.watcher.add(originalLayout); },
    handleHotUpdate({ file, server }) {
      if (file === originalLayout) {
        server.ws.send({ type: "full-reload" });
        return [];
      }
    },
  }, scenarioFiles()],
  root: fileURLToPath(new URL("./app", import.meta.url)),
  base: "./",
  server: process.env.PORT ? { port: Number(process.env.PORT), strictPort: true } : {},
  resolve: {
    alias: { "/src": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  build: {
    outDir: fileURLToPath(new URL("./dist", import.meta.url)),
    // Start clean: dist is what gets deployed, and stale bundles could carry private scenarios.
    emptyOutDir: true,
  },
});
