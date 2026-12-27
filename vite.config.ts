import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { classicTemplate } from "./src/app/classic-template.ts";

const originalLayout = fileURLToPath(new URL("./web/layout.html", import.meta.url));
const tutorialIcon = fileURLToPath(new URL("./web/public/textures/earthy-256.webp", import.meta.url));
const examplesDir = fileURLToPath(new URL("./examples/", import.meta.url));

/** Private study files: listed while developing, never written into a build unless SIM95_PRIVATE=1. */
const PRIVATE_SCENARIO = /^private-.*\.json$/;
const LIBRARY_ID = "virtual:scenario-library";

/** Buttons and desktop icons that open one scenario, each on a line of its own. */
const SCENARIO_BUTTON = /^.*<button\b[^>]*\bdata-action="(?:scenario|start):([\w.-]+)".*<\/button>\n/gm;
const SCENARIO_ICON = /^ *\{ name: .*\baction: "scenario:([\w.-]+)".*\},?\n/gm;
/** What Getting Started does with a scenario, by its file: an entry of STORIES or STARTERS, on one line or up to its closing brace. */
const SCENARIO_ENTRY = /^  "([\w.-]+\.json)": (?:.*\{\n[^]*?\n  \},|.*,)\n/gm;
const LAUNCHERS: Readonly<Record<string, RegExp>> = { "/src/app/desktop.ts": SCENARIO_ICON, "/src/app/stories.ts": SCENARIO_ENTRY, "/src/app/classic-main.ts": SCENARIO_ENTRY };

/**
 * The scenario files in examples/: their names for the Scenarios menu (virtual:scenario-library)
 * and plain files at scenarios/<name>.json, which the menu fetches when one is opened and a page
 * can open with ?scenario=scenarios/<name>.json.
 * A build made without some of them also leaves out the buttons, icons and cards that go with them.
 */
function scenarioFiles(): Plugin {
  let includePrivate = false;
  const files = (): string[] => readdirSync(examplesDir)
    .filter(file => file.endsWith(".json") && (includePrivate || !PRIVATE_SCENARIO.test(file)))
    .sort();
  const withoutMissing = (text: string, launchers: RegExp): string => {
    const present = new Set(files());
    return text.replace(launchers, (line, file: string) => present.has(file) ? line : "");
  };
  return {
    name: "scenario-files",
    configResolved(config) { includePrivate = config.command === "serve" || process.env.SIM95_PRIVATE === "1"; },
    resolveId(id) { return id === LIBRARY_ID ? `\0${LIBRARY_ID}` : undefined; },
    load(id) {
      if (id !== `\0${LIBRARY_ID}`) return undefined;
      const entries = files().map(file => {
        this.addWatchFile(examplesDir + file);
        let name = file.replace(/\.json$/, "");
        try { name = String((JSON.parse(readFileSync(examplesDir + file, "utf8")) as { name?: unknown }).name ?? name); } catch { /* listed by file name; opening it reports the error */ }
        return [file, name];
      });
      return `export default ${JSON.stringify(Object.fromEntries(entries))};`;
    },
    transformIndexHtml: { order: "pre", handler: html => withoutMissing(html, SCENARIO_BUTTON) },
    transform: {
      order: "pre",
      handler(code, id) {
        const file = Object.keys(LAUNCHERS).find(end => id.endsWith(end));
        return file ? { code: withoutMissing(code, LAUNCHERS[file]!), map: null } : undefined;
      },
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
  root: fileURLToPath(new URL("./web", import.meta.url)),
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
