// sim95 serve [dir] [--port 4195] [--host 127.0.0.1]
//
// Previews a website the way it will be deployed: `dir` (default: the current folder) at /, and
// the simulator at /sim95/, as `sim95 site` would copy it. A page in `dir` embeds a scenario with
//   <script src="/sim95/sim95-embed.js"></script>
//   <div data-sim95-scenario="my-scenario.json"></div>
// When `dir` has no index.html, / lists its scenario files with links to open and embed each.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { appDir } from "./paths.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".wasm": "application/wasm", ".txt": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8",
  ".ico": "image/x-icon", ".woff2": "font/woff2", ".bin": "application/octet-stream",
};

/** The file under `root` that `urlPath` names, or null if it escapes `root` or does not exist. */
function fileIn(root: string, urlPath: string): string | null {
  let decoded: string;
  try { decoded = decodeURIComponent(urlPath); } catch { return null; }
  if (decoded.includes("\0")) return null;
  let path = resolve(root, `.${sep}${normalize(decoded)}`);
  const inside = relative(root, path);
  if (inside.startsWith("..") || isAbsolute(inside)) return null;
  if (existsSync(path) && statSync(path).isDirectory()) path = join(path, "index.html");
  return existsSync(path) && statSync(path).isFile() ? path : null;
}

/** Scenario files in `dir`: JSON with a top-level version and satellites list. */
export function scenarioFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (folder: string, depth: number): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "sim95") continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory() && depth < 3) walk(path, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".json")) {
        try {
          const data = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; satellites?: unknown };
          if (data.version === 1 && Array.isArray(data.satellites)) found.push(relative(dir, path).split(sep).join("/"));
        } catch { /* not a scenario */ }
      }
    }
  };
  walk(dir, 0);
  return found.sort();
}

function listing(dir: string): string {
  const files = scenarioFiles(dir);
  const escape = (text: string) => text.replace(/[&<>"]/g, char => `&#${char.charCodeAt(0)};`);
  const rows = files.map(file => `<li><a href="/sim95/?scenario=/${encodeURI(file)}">${escape(file)}</a> · <a href="#" data-embed="/${escape(file)}">embed below</a></li>`).join("\n");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>sim95 preview</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:900px;margin:32px auto;padding:0 16px;color:#222;background:#fff}code{background:#f2f2f2;padding:1px 4px}#sim{margin-top:16px}</style></head><body>
<h1>sim95 preview</h1><p>Serving <code>${escape(dir)}</code> at <code>/</code> and the simulator at <code>/sim95/</code>.</p>
${files.length ? `<ul>${rows}</ul>` : "<p>No scenario files here yet. Make one with <code>npx sim95 new my-scenario.json</code>.</p>"}
<p>Embed one in a page of your own:</p><pre><code>&lt;script src="/sim95/sim95-embed.js"&gt;&lt;/script&gt;
&lt;div data-sim95-scenario="${escape(files[0] ?? "my-scenario.json")}" data-height="520"&gt;&lt;/div&gt;</code></pre>
<div id="sim"></div>
<script src="/sim95/sim95-embed.js"></script>
<script>document.querySelectorAll("[data-embed]").forEach(function (link) { link.addEventListener("click", function (event) { event.preventDefault(); Sim95.embed("#sim", { scenario: link.dataset.embed, height: 520 }); }); });</script>
</body></html>`;
}

export function serveCommand(args: readonly string[]): number {
  const option = (name: string, fallback: string): string => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] ?? fallback : fallback; };
  const dir = resolve(args.find((arg, index) => !arg.startsWith("--") && !args[index - 1]?.startsWith("--")) ?? ".");
  const port = Number(option("--port", "4195"));
  const host = option("--host", "127.0.0.1");
  if (!existsSync(join(appDir, "index.html"))) {
    console.error(`The simulator is not built at ${appDir}. In the sim95 repository, run npm run build.`);
    return 1;
  }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    let file: string | null = null;
    if (url.pathname === "/sim95") { response.writeHead(301, { location: "/sim95/" }).end(); return; }
    if (url.pathname.startsWith("/sim95/")) file = fileIn(appDir, url.pathname.slice("/sim95".length));
    else file = fileIn(dir, url.pathname);
    if (!file && url.pathname === "/") {
      response.writeHead(200, { "content-type": TYPES[".html"]!, "cache-control": "no-store" }).end(listing(dir));
      return;
    }
    if (!file) { response.writeHead(404, { "content-type": TYPES[".txt"]! }).end(`Not found: ${url.pathname}\n`); return; }
    // No caching, so an edited scenario or a new simulator build shows on reload.
    response.writeHead(200, { "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store" });
    response.end(readFileSync(file));
  });
  server.on("error", error => { console.error(`Cannot serve on ${host}:${port}: ${error.message}`); process.exitCode = 1; });
  server.listen(port, host, () => {
    const base = `http://${host}:${port}`;
    console.log(`Serving ${dir} at ${base}/ and the simulator at ${base}/sim95/`);
    for (const file of scenarioFiles(dir)) console.log(`  ${file}: ${base}/sim95/?scenario=/${encodeURI(file)}`);
    console.log("Press Ctrl+C to stop.");
  });
  return 0;
}
