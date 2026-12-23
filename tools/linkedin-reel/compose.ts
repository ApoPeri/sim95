//   node tools/linkedin-reel/compose.ts [shots...]
// Draws the pointer and the film camera over the filmed frames (see studio.ts) and encodes one
// 1920x1080, 60 fps clip per shot into linkedin-reel/clips/.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { launch, type Move, type Take, FPS, VIEW } from "./studio.ts";

const WORK = process.env.WORK ?? "/tmp/linkedin-reel", OUT = process.env.OUT ?? "linkedin-reel/clips", W = 1920, H = 1080;
const wanted = process.argv.slice(2), names = readdirSync(join(WORK, "takes")).filter(n => !wanted.length || wanted.some(w => n.includes(w))).sort();
mkdirSync(OUT, { recursive: true });

const ease = (t: number) => t < 0 ? 0 : t > 1 ? 1 : t * t * t * (10 - 15 * t + 6 * t * t);
/** Camera centre and zoom at a frame: each move starts from wherever the last one had got to. */
export function cameraAt(moves: readonly Move[], frame: number, view = VIEW): { x: number; y: number; zoom: number } {
  let at = { x: view.width / 2, y: view.height / 2, zoom: 1 };
  moves.forEach((m, i) => {
    if (frame < m.frame) return;
    const k = ease((Math.min(frame, moves[i + 1]?.frame ?? Infinity) - m.frame) / m.frames), zoom = at.zoom * (m.zoom / at.zoom) ** k;
    at = { x: at.x + (m.x - at.x) * k, y: at.y + (m.y - at.y) * k, zoom };
  });
  const hw = view.width / 2 / at.zoom, hh = view.height / 2 / at.zoom;
  return { zoom: at.zoom, x: Math.min(view.width - hw, Math.max(hw, at.x)), y: Math.min(view.height - hh, Math.max(hh, at.y)) };
}

const PAINTER = `
const canvas = document.createElement("canvas"); canvas.width = ${W}; canvas.height = ${H}; const g = canvas.getContext("2d", { alpha: false }); g.imageSmoothingQuality = "high";
const arrow = new Path2D("M0 0V16.2L3.9 12.6L6.6 18.9L9.3 17.7L6.7 11.6H12Z");
const hand = new Path2D("M5.2 0.9C5.2-0.4 7.6-0.4 7.6 0.9V6.4L8.3 6.3C8.6 5.5 10.4 5.6 10.6 6.6L11.2 6.6C11.7 6 13.2 6.2 13.4 7.3L14 7.4C14.8 7.2 15.8 7.7 15.8 8.8V12.4C15.8 15.6 14 18.4 10.8 18.4H9C6.8 18.4 5.7 17.4 4.6 15.7L1 10.6C0.2 9.3 1.8 8.2 2.9 9.1L5.2 11.2Z");
const beam = new Path2D("M-3 -8H-1L0 -7L1 -8H3M0 -7V7M-3 8H-1L0 7L1 8H3");
window.paint = async (url, cam, x, y, down, shape, view, pointer) => {
  const image = await createImageBitmap(await (await fetch(url)).blob()), s = image.width / view.width, w = view.width / cam.zoom, h = view.height / cam.zoom, left = cam.x - w / 2, top = cam.y - h / 2;
  g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(image, left * s, top * s, w * s, h * s, 0, 0, ${W}, ${H}); image.close();
  const k = ${W} / w, size = 1.15 * (down ? 0.92 : 1); g.setTransform(k * size, 0, 0, k * size, (x - left) * k, (y - top) * k); g.lineJoin = "round";
  if (!pointer) { /* the picture alone */ }
  else if (shape === "text") { g.lineWidth = 2.6; g.strokeStyle = "#fff"; g.stroke(beam); g.lineWidth = 1.1; g.strokeStyle = "#000"; g.stroke(beam); }
  else { const p = shape === "pointer" ? hand : arrow; if (shape === "pointer") g.translate(-6.4, 0); g.shadowColor = "rgba(0,0,0,.4)"; g.shadowBlur = 5; g.shadowOffsetY = 2; g.lineWidth = 2.4; g.strokeStyle = shape === "pointer" ? "#000" : "#fff"; g.stroke(p); g.shadowColor = "transparent"; g.fillStyle = shape === "pointer" ? "#fff" : "#000"; g.fill(p); }
  const blob = await new Promise(r => canvas.toBlob(r, "image/jpeg", 0.96)), bytes = new Uint8Array(await blob.arrayBuffer()); let t = ""; for (let i = 0; i < bytes.length; i += 32768) t += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(t);
};`;

const browser = await launch();
await Promise.all(names.map(async name => {
  const dir = join(WORK, "takes", name), take = JSON.parse(readFileSync(join(dir, "take.json"), "utf8")) as Take, page = await browser.newPage();
  await page.route("http://reel.local/**", r => { const f = new URL(r.request().url()).pathname; return f === "/" ? r.fulfill({ contentType: "text/html", body: "" }) : r.fulfill({ path: join(dir, f) }); });
  await page.goto("http://reel.local/"); await page.evaluate(PAINTER);
  const ffmpeg = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-r", String(FPS), "-i", "-", "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-c:v", "libx264", "-preset", "fast", "-crf", "15", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-movflags", "+faststart", join(OUT, `${name}.mp4`)], { stdio: ["pipe", "inherit", "inherit"] });
  const paint = (i: number) => { const [x, y, down, shape] = take.rows[i]!; return page.evaluate(a => (window as any).paint(...a), [`/${String(i).padStart(5, "0")}.jpg`, cameraAt(take.camera, i, take.view), x, y, down, shape, take.view, take.pointer ?? true] as const) as Promise<string>; };
  for (let i = 0; i < take.frames; i += 1) if (!ffmpeg.stdin.write(Buffer.from(await paint(i), "base64"))) await new Promise(r => ffmpeg.stdin.once("drain", r));
  ffmpeg.stdin.end(); await new Promise<void>((ok, no) => ffmpeg.on("close", code => code ? no(new Error(`ffmpeg ${code}`)) : ok()));
  console.log(`${name}: ${(take.frames / FPS).toFixed(1)} s`); await page.close();
}));
await browser.close();
