import { fileURLToPath } from "node:url";
import { createReadStream } from "node:fs";
import { defineConfig } from "vite";
const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
// The film's own page, over the simulator's source and assets. Serves on this computer only.
export default defineConfig({
  root: at("."), publicDir: at("../../web/public"),
  server: { host: "127.0.0.1", port: Number(process.env.PORT ?? 4310), strictPort: true, hmr: false, watch: null, fs: { allow: [at("../..")] } },
  plugins: [{ name: "film-files", configureServer(server) { server.middlewares.use((request, response, next) => {
    const files: Record<string, string> = { "/film/moon-relief.bin": "../../cinematic/.cache/moon-relief.bin", "/film/families.json": "../../cinematic/.cache/families.json", "/film/score.wav": "../../cinematic/score.wav", "/film/spiral.json": "../../examples/lowthrust-moon-spiral.json" };
    const file = files[(request.url ?? "").split("?")[0]!]; if (!file) { next(); return; }
    createReadStream(at(file)).on("error", () => { response.statusCode = 404; response.end(); }).pipe(response);
  }); } }],
});
