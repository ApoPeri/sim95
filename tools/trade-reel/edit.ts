// Cuts the trade-study reel from every cinematic's footage, on the soundtrack's own beats.
//   TRACK=song.mp3 node tools/trade-reel/edit.ts          -> trade-reel/trade-sensor-1080p.mp4
//   DRAFT=1 for a quick small one, SOUND=1 for the sound alone, LIST=1 for the timings.
import { spawnSync, execFile } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { cuts as cutList, DROP, LENGTH } from "./cuts.ts";

const run = promisify(execFile), FPS = 60, DRAFT = process.env.DRAFT === "1", track = process.env.TRACK;
const OUT = "trade-reel", PARTS = join(OUT, ".parts"), [W, H] = DRAFT ? [960, 540] : [1920, 1080];
/** The finished sound: the arpeggio with six of its twenty turns left out, into the rumble, then on to the drop at 1:20 and past it. */
const T0 = 0.94, TURN = 1.4493, TRACK_DROP = 79.83, JOIN = 22.5, GAIN = process.env.GAIN ?? "6";
function sound(file: string): void {
  const a = 8 * TURN, b = T0 + 14 * TURN, x = 0.2, y = 1.6, c = TRACK_DROP - (DROP - JOIN);
  const filter = `[0:a]aresample=48000,asplit=3[p][q][r];[p]atrim=${T0}:${T0 + a + x / 2},asetpts=PTS-STARTPTS[s1];[q]atrim=${b - x / 2}:${b + JOIN - a + y / 2},asetpts=PTS-STARTPTS[s2];[r]atrim=${c - y / 2}:${c + LENGTH - JOIN + 0.5},asetpts=PTS-STARTPTS[s3];`
    + `[s1][s2]acrossfade=d=${x}:c1=qsin:c2=qsin,volume=3dB[o];[o][s3]acrossfade=d=${y}:c1=qsin:c2=qsin,volume=${GAIN}dB,alimiter=limit=0.78:level=0:attack=3:release=80,afade=t=in:d=0.02,afade=t=out:st=${LENGTH - 2.4}:d=2.4,atrim=0:${LENGTH}[out]`;
  const r = spawnSync("ffmpeg", ["-y", "-v", "error", "-i", track!, "-filter_complex", filter, "-map", "[out]", file], { stdio: "inherit" }); if (r.status) process.exit(r.status);
}
const FILM = "cinematic/light-4k.mp4", IMAGERY = "imagery-reel/imagery-1080p.mp4", clip = (dir: string) => (n: string) => `${dir}/${n}.mp4`;

/** Footage between `in` and `out` seconds, fitted to end at `to`. `lift` brightens the dark films for a phone. */
interface Cut { name: string; src: string; in: number; out: number; to: number; lift?: number }
const cuts: Cut[] = cutList({ FILM, IMAGERY, NEW: clip("trade-reel/clips"), REEL: clip("linkedin-reel/clips"), SHOW: clip("linkedin-reel/showcase-clips") });
let from = 0; const list = cuts.map((c, i) => { const start = from; from = Math.round(c.to * FPS); return { ...c, from: start, frames: from - start, file: join(PARTS, `${String(i).padStart(2, "0")}.mp4`) }; });
for (const c of list) console.log(`${(c.from / FPS).toFixed(2).padStart(6)}  ${(c.frames / FPS).toFixed(2)} s  x${((c.out - c.in) / (c.frames / FPS)).toFixed(2)}  ${c.name}`);
if (process.env.LIST) process.exit(0);
if (process.env.SOUND) { sound(join(OUT, "sound.wav")); process.exit(0); }
rmSync(PARTS, { recursive: true, force: true }); mkdirSync(PARTS, { recursive: true });

async function part(c: typeof list[number]): Promise<void> {
  const speed = (c.out - c.in) / (c.frames / FPS), filter = [`setpts=(PTS-STARTPTS)/${speed.toFixed(5)}`, `fps=${FPS}`,
    `scale=${W}:${H}:flags=lanczos`,
    ...(c.lift ? [`eq=gamma=${c.lift}`] : []), `tpad=stop_mode=clone:stop=30`, "format=yuv420p"].join(",");
  await run("ffmpeg", ["-y", "-v", "error", "-ss", String(c.in), "-t", String(c.out - c.in + 0.1), "-i", c.src, "-an", "-vf", filter, "-frames:v", String(c.frames), "-c:v", "libx264", "-preset", DRAFT ? "veryfast" : "medium", "-crf", DRAFT ? "24" : "12", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", c.file]);
}
const queue = [...list]; await Promise.all(Array.from({ length: 4 }, async () => { for (let c = queue.shift(); c; c = queue.shift()) await part(c); }));
writeFileSync(join(PARTS, "list.txt"), list.map(c => `file '${c.file.split("/").pop()}'`).join("\n"));
const out = join(OUT, DRAFT ? "draft.mp4" : "trade-sensor-1080p.mp4"), wav = join(PARTS, "sound.wav"); if (track) sound(wav);
const done = spawnSync("ffmpeg", ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", join(PARTS, "list.txt"), ...(track ? ["-i", wav, "-map", "0:v", "-map", "1:a", "-c:a", "aac", "-b:a", "256k"] : []),
  "-vf", `fade=t=out:st=${LENGTH - 0.9}:d=0.9`, "-c:v", "libx264", "-preset", DRAFT ? "veryfast" : "slow", "-crf", DRAFT ? "24" : "17", "-maxrate", "18M", "-bufsize", "36M", "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-t", String(LENGTH), "-movflags", "+faststart", out], { stdio: "inherit" });
if (done.status) process.exit(done.status); rmSync(PARTS, { recursive: true, force: true }); console.log(out);
