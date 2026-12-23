//   node tools/cinematic/record.ts still 6 12.5 …      one PNG per film second, in cinematic/stills/
//   node tools/cinematic/record.ts film [from] [to]    cinematic/.cache/picture.mp4 (every frame, no sound)
// SIZE=1920x1080 (default 3840x2160), SAMPLES=moments per frame, FPS=60, OUT=path
import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { createServer as vite } from "vite";

const [mode = "still", ...rest] = process.argv.slice(2), [W, H] = (process.env.SIZE ?? "3840x2160").split("x").map(Number) as [number, number], FPS = Number(process.env.FPS ?? 60), SAMPLES = Number(process.env.SAMPLES ?? (mode === "still" ? 8 : 4));
const PORT = Number(process.env.PORT ?? 4310), SINK = PORT + 1; process.env.PORT = String(PORT);
mkdirSync("cinematic/stills", { recursive: true });
let take: (frame: Buffer) => Promise<void> = async () => {};
const sink = createServer((request, response) => { const parts: Buffer[] = []; request.on("data", d => parts.push(d)); request.on("end", () => void take(Buffer.concat(parts)).then(() => { response.writeHead(200, { "Access-Control-Allow-Origin": "*" }); response.end("ok"); }, e => { console.error(e); response.writeHead(500, { "Access-Control-Allow-Origin": "*" }); response.end(); })); }).listen(SINK, "127.0.0.1");
const server = await vite({ configFile: "tools/cinematic/vite.config.ts", logLevel: "error" }); await server.listen();
const browser = await chromium.launch({ headless: true, channel: "chromium", args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist", "--js-flags=--expose-gc"] });
const page = await (await browser.newContext({ viewport: { width: W / 2, height: H / 2 }, deviceScaleFactor: 2 })).newPage();
page.on("console", m => { if (m.type() === "error" || m.type() === "warning") console.log(`page ${m.type()}:`, m.text().slice(0, 1500)); }); let broken: (e: Error) => void; const failure = new Promise<never>((_, no) => { broken = no; }); failure.catch(() => {}); page.on("pageerror", e => broken(e));
await page.goto(`http://127.0.0.1:${PORT}/?record`); await Promise.race([failure, page.waitForFunction(() => document.title === "Light: ready", undefined, { timeout: 45_000 })]).catch(async e => { console.error("Not ready:", e); await browser.close(); process.exit(1); });
const send = (t: number) => page.evaluate(([a, b, c, d]) => (window as any).film.send(a, b, c, d), [t, SAMPLES, `http://127.0.0.1:${SINK}/`, FPS] as const);
const ffmpeg = (args: string[]) => { const p = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${W}x${H}`, "-r", String(FPS), "-i", "-", ...args], { stdio: ["pipe", "inherit", "inherit"] }); return { write: (b: Buffer) => new Promise<void>((ok, no) => p.stdin.write(b, e => e ? no(e) : ok())), end: () => new Promise<void>((ok, no) => { p.on("close", c => c ? no(new Error(`ffmpeg ${c}`)) : ok()); p.stdin.end(); }) }; };
try {
  if (mode === "still") for (const t of rest.map(Number)) { const out = ffmpeg(["-vf", "vflip", "-frames:v", "1", `cinematic/stills/${t.toFixed(1).padStart(5, "0")}.png`]), began = Date.now(); take = out.write; await send(t); await out.end(); console.log(`${t} s in ${Date.now() - began} ms`); }
  else {
    const length = await page.evaluate(() => (window as any).film.length), from = Number(rest[0] ?? 0), to = Number(rest[1] ?? length), n = Math.round((to - from) * FPS), began = Date.now();
    const out = ffmpeg(["-vf", "vflip,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-c:v", "libx264", "-preset", "medium", "-crf", process.env.CRF ?? "14", "-g", "60", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", process.env.OUT ?? "cinematic/.cache/picture.mp4"]); take = out.write;
    for (let i = 0; i < n; i += 1) { await send(from + i / FPS); if (i % 300 === 299) console.log(`${i + 1}/${n} frames, ${((Date.now() - began) / (i + 1)).toFixed(0)} ms each, ${((n - i - 1) * (Date.now() - began) / (i + 1) / 60000).toFixed(1)} min left`); }
    await out.end(); console.log(`${n} frames in ${((Date.now() - began) / 60000).toFixed(1)} min`);
  }
} finally { await browser.close(); await server.close(); sink.close(); }
