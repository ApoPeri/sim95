// Cuts the imagery reel: node tools/imagery-reel/edit.ts [parts...]   → imagery-reel/imagery-1080p.mp4
// Every cut sits on a bar line of score.ts (2.2 s a bar). $WORK holds render.ts's frames and
// compose.ts's clips ($WORK/clips); $REAL is the 1920x1080 photograph the film opens on.
//   AT=3.2 node tools/imagery-reel/edit.ts opening     one picture of a part, that many seconds in
import { chromium } from "@playwright/test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const WORK = process.env.WORK ?? "/tmp/imagery-reel", REAL = process.env.REAL ?? join(WORK, "real.png"), OUT = "imagery-reel", BAR = 2.2, FPS = 60, AT = process.env.AT;
const X264 = ["-r", String(FPS), "-an", "-c:v", "libx264", "-preset", "medium", "-crf", "14", "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];
const YUV = "scale=1920:1080:out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1";

/** In page: draws a part at a time (s). Pictures are asked for by path under /work/. */
const PAINTER = `
const canvas = document.createElement("canvas"); canvas.width = 1920; canvas.height = 1080; const g = canvas.getContext("2d", { alpha: false }); g.imageSmoothingQuality = "high";
const held = new Map(), picture = async path => { if (!held.has(path)) { held.set(path, createImageBitmap(await (await fetch(path)).blob())); if (held.size > 8) { const old = held.keys().next().value; (await held.get(old)).close(); held.delete(old); } } return held.get(path); };
const ease = x => { x = Math.max(0, Math.min(1, x)); return x * x * x * (10 - 15 * x + 6 * x * x); }, frame = (dir, i) => "/work/" + dir + "/" + String(Math.max(0, Math.floor(i + 1e-6))).padStart(5, "0") + ".png";
const CRAFT = [925, 565];
// The photograph and the simulated picture of it, laid craft on craft.
const about = z => g.setTransform(z, 0, 0, z, CRAFT[0] * (1 - z), CRAFT[1] * (1 - z));
const real = async z => { const p = await picture("/real"); about(z); g.drawImage(p, 0, 0, 1920, 1080); }, sim = async (z, i) => { const p = await picture(frame("encounter", i)); about(z); g.drawImage(p, -68.5, -428.5, 1987, 1987); };
const only = async (x0, x1, draw) => { if (x1 <= x0) return; g.save(); g.setTransform(1, 0, 0, 1, 0, 0); g.beginPath(); g.rect(x0, 0, x1 - x0, 1080); g.clip(); await draw(); g.restore(); };
const line = x => { if (x < 1 || x > 1919) return; g.setTransform(1, 0, 0, 1, 0, 0); g.fillStyle = "rgba(255,255,255,.92)"; g.fillRect(x - 1, 0, 2, 1080); };
const say = (text, x, y, alpha = 1, align = "left") => { if (alpha <= 0) return; g.setTransform(1, 0, 0, 1, 0, 0); g.font = "500 26px Inter, 'Helvetica Neue', Helvetica, sans-serif"; g.textAlign = align; g.shadowColor = "rgba(0,0,0,.75)"; g.shadowBlur = 8; g.fillStyle = "rgba(255,255,255," + 0.92 * alpha + ")"; g.fillText(text, x, y); g.shadowBlur = 0; };
const near = (x, a, b) => Math.max(0, Math.min(1, Math.min(x - a, b - x) / 90));
const B = ${BAR}, OSM = "Simulated  ·  Map data © OpenStreetMap contributors";
const parts = {
  opening: async t => { const z = 1 + 0.03 * Math.min(1, t / (3 * B)), x = 1920 * ease((t - 1.72 * B) / (1.15 * B)); await only(x, 1920, () => real(z)); await only(0, x, () => sim(z, (t - 2 * B) * 30)); line(x); say("Simulated", x - 22, 1034, near(x, 170, 1900) || (x > 1919 ? 0 : 0), "right"); say("Real", x + 22, 1034, near(x, 330, 1840)); if (x > 1500) say("Simulated", 62, 1034, ease((x - 1500) / 420)); },
  city: async t => { const p = await picture(frame("city", 24 + t * 30)); g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(p, 0, 0, 1920, 1080); say(OSM, 62, 1034); },
  hours: async t => { const p = await picture(frame("hours", Math.min(239, t * 30))); g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(p, 0, 0, 1920, 1080); say(OSM, 62, 1034); },
  port: async t => { const y = 500 + 26 * t, lay = async name => { const p = await picture("/work/port/" + name + "/00000.png"); g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(p, 0, -y, 1920, 1920); }, a = 1920 * ease((t - B + 0.25) / 0.8), b = 1920 * ease((t - 2 * B + 0.25) / 0.8); await only(a, 1920, () => lay("optical")); await only(b, a, () => lay("sar-1")); await only(0, b, () => lay("sar-3")); line(a); line(b); say("Simulated", 62, 1034); },
  closing: async t => { const z = 1.03 - 0.03 * ease(t / (2 * B)), x = 1920 - 995 * ease((t + 0.1) / (0.9 * B)); /* the photograph keeps its credit */ await only(0, x, () => sim(z, 5 + (t * 30) % 38)); await only(x, 1920, () => real(z)); line(x); const on = near(x, -500, 1840); say("Simulated", x - 22, 1034, on, "right"); say("Real", x + 22, 1034, on); const out = ease((t - 5.4) / 0.9); if (out > 0) { g.setTransform(1, 0, 0, 1, 0, 0); g.fillStyle = "rgba(0,0,0," + out + ")"; g.fillRect(0, 0, 1920, 1080); } },
};
window.paint = async (name, t) => { await parts[name](t); const bytes = new Uint8Array(await (await new Promise(r => canvas.toBlob(r, "image/jpeg", 0.97))).arrayBuffer()); let s = ""; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(s); };`;

/** The film: a painted part, or a clip of the program from \`from\` seconds in. Lengths in bars. */
const CUT: readonly { name: string; bars: number; clip?: string; from?: number; speed?: number }[] = [
  { name: "opening", bars: 5 }, { name: "city", bars: 5.2 / BAR }, { name: "hours", bars: 8 / BAR },
  { name: "route", bars: 3, clip: "route", from: 0.2 }, { name: "passes", bars: 3, clip: "passes", from: 1 }, { name: "coverage", bars: 2, clip: "coverage", from: 0.5 },
  { name: "port", bars: 3 }, { name: "live", bars: 4, clip: "live", from: 0.9, speed: 1.15 }, { name: "closing", bars: 6.4 / BAR },
];

const wanted = process.argv.slice(2), dir = join(WORK, "parts"); mkdirSync(dir, { recursive: true }); mkdirSync(OUT, { recursive: true });
const pipe = (args: string[]) => { const p = spawn("ffmpeg", ["-y", "-loglevel", "error", ...args], { stdio: ["pipe", "inherit", "inherit"] }); return { p, done: new Promise<void>((ok, no) => p.on("close", c => c ? no(new Error(`ffmpeg ${c}`)) : ok())) }; };
let bar = 0; const spans = CUT.map(c => { const from = Math.round(bar * BAR * FPS); bar += c.bars; return { ...c, frames: Math.round(bar * BAR * FPS) - from }; });
const browser = await chromium.launch();
await Promise.all(spans.filter(s => !wanted.length || wanted.includes(s.name)).map(async s => {
  const to = join(dir, `${s.name}.mp4`);
  if (s.clip) { if (AT === undefined) { const { p, done } = pipe(["-ss", String(s.from), "-i", join(WORK, "clips", `${s.clip}.mp4`), "-vf", `setpts=PTS/${s.speed ?? 1},fps=${FPS},${YUV},tpad=stop_mode=clone:stop_duration=2`, "-frames:v", String(s.frames), ...X264, to]); p.stdin.end(); await done; } }
  else {
    const page = await browser.newPage(); page.on("pageerror", e => console.log(s.name, e.message));
    await page.route("http://reel.local/**", r => { const f = new URL(r.request().url()).pathname; return f === "/" ? r.fulfill({ contentType: "text/html", body: "" }) : r.fulfill({ path: f === "/real" ? REAL : join(WORK, f.replace("/work/", "")) }); });
    await page.goto("http://reel.local/"); await page.evaluate(PAINTER); const paint = (t: number) => page.evaluate(([n, x]) => (window as any).paint(n, x), [s.name, t] as const).then(d => Buffer.from(d as string, "base64"));
    if (AT !== undefined) writeFileSync(join(dir, `${s.name}-${AT}.jpg`), await paint(Number(AT)));
    else { const { p, done } = pipe(["-f", "image2pipe", "-c:v", "mjpeg", "-r", String(FPS), "-i", "-", "-vf", YUV, ...X264, to]); for (let i = 0; i < s.frames; i += 1) if (!p.stdin.write(await paint(i / FPS))) await new Promise(r => p.stdin.once("drain", r)); p.stdin.end(); await done; }
    await page.close();
  }
  console.log(`${s.name}: ${(s.frames / FPS).toFixed(2)} s`);
}));
await browser.close();
if (AT === undefined && spans.every(s => existsSync(join(dir, `${s.name}.mp4`)))) {
  const list = join(dir, "list.txt"), total = spans.reduce((n, s) => n + s.frames, 0) / FPS; writeFileSync(list, spans.map(s => `file '${s.name}.mp4'\n`).join(""));
  const { status, stderr } = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, "-i", `${OUT}/score.wav`, "-map", "0:v", "-map", "1:a", "-t", String(total), "-af", `loudnorm=I=-15:TP=-1.5:LRA=11,aresample=48000,afade=t=out:st=${total - 0.9}:d=0.9`, "-c:v", "libx264", "-preset", "slow", "-crf", "17", "-maxrate", "24M", "-bufsize", "48M", "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv", "-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart", `${OUT}/imagery-1080p.mp4`], { encoding: "utf8" });
  if (status) throw new Error(stderr); console.log(`film: ${total.toFixed(2)} s`);
}
