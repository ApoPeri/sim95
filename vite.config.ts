import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { classicTemplate } from "./src/app/classic-template.ts";

const originalLayout = fileURLToPath(new URL("./app/layout.html", import.meta.url));
const tutorialIcon = fileURLToPath(new URL("./app/public/textures/earthy.png", import.meta.url));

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
  }],
  root: fileURLToPath(new URL("./app", import.meta.url)),
  base: "./",
  server: process.env.PORT ? { port: Number(process.env.PORT), strictPort: true } : {},
  resolve: {
    alias: { "/src": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  build: {
    outDir: fileURLToPath(new URL("./dist", import.meta.url)),
    emptyOutDir: false,
  },
});
