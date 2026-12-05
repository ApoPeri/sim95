import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { celestrakGroupUrl, type TleCatalogManifest } from "../src/app/tle-catalog.ts";
import { parseTleText } from "../src/core/propagation/sgp4.ts";

const outDir = fileURLToPath(new URL("../web/public/tle/", import.meta.url));
mkdirSync(outDir, { recursive: true });

// Remove legacy per-group .tle files now superseded by active.tle
for (const file of readdirSync(outDir)) {
  if (file.endsWith(".tle") && file !== "active.tle") {
    unlinkSync(`${outDir}${file}`);
  }
}

const activeFile = `${outDir}active.tle`;
const force = process.argv.includes("--force");

if (!force && existsSync(activeFile)) {
  console.log("web/public/tle/active.tle already exists (pass --force to re-fetch from CelesTrak).");
  process.exit(0);
}

const url = celestrakGroupUrl("active");
process.stdout.write("Fetching CelesTrak active catalog... ");
const response = await fetch(url, { headers: { "User-Agent": "sim95-tle-catalog-fetcher/1.0" } });
if (!response.ok) {
  console.error(`HTTP ${response.status}`);
  process.exit(1);
}
const text = (await response.text()).replace(/\r\n/g, "\n").trim();
const parsed = parseTleText(text);
if (parsed.length === 0) {
  console.error("no valid TLEs returned");
  process.exit(1);
}
const payload = `${text}\n`;
writeFileSync(activeFile, payload, "utf8");
const bytes = Buffer.byteLength(payload, "utf8");
const manifest: TleCatalogManifest = {
  fetchedAt: new Date().toISOString(),
  source: url,
  count: parsed.length,
  bytes,
};
writeFileSync(`${outDir}manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(`${parsed.length} active satellites (${(bytes / 1024).toFixed(1)} KB) saved to web/public/tle/active.tle`);
