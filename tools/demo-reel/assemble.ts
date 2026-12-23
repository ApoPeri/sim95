// Builds the reel from recorded clips and a cut list, without recording anything.
//
//   node tools/demo-reel/assemble.ts            # demo-reel/edit.json -> demo-reel/reel.mp4
//   node tools/demo-reel/assemble.ts my-cut.json
//
// edit.json:
//   {
//     "fade": 0.3,                 // default dissolve between shots, s (0: hard cuts)
//     "target": 60,                // optional: warn when the cut is not this long
//     "shots": [
//       { "clip": "opener", "seconds": 3 },
//       { "clip": "nei", "in": 1.2, "out": 5.0, "seconds": 4.5, "fade": 0 },
//       { "clip": "bus", "skip": true },
//       ...
//     ]
//   }
//
// clip     a raw recording, demo-reel/raw/<clip>.mp4 (real time, as captured)
// in, out  trim points in that recording, s (default: whole clip)
// seconds  time on screen; the trimmed part is sped up or slowed to fit (default: real speed)
// fade     dissolve into the NEXT shot, s (default: the top-level fade)
// skip     leave the shot out without deleting its line
//
// Segments are cached in demo-reel/cut/ by their settings, so changing one shot re-encodes
// only that shot plus the final join.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const FPS = 30, W = 1920, H = 1080;

export interface CutShot { clip: string; in?: number; out?: number | null; seconds?: number; fade?: number; skip?: boolean }
export interface CutList { fade?: number; target?: number; shots: CutShot[] }

function duration(file: string): number {
  return Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]).toString().trim());
}

export function assemble(out: string, editFile = join(out, "edit.json")): string {
  const cut = JSON.parse(readFileSync(editFile, "utf8")) as CutList;
  const defaultFade = cut.fade ?? 0.3;
  const shots = cut.shots.filter(shot => !shot.skip);
  if (shots.length === 0) throw new Error(`${editFile} has no shots`);
  const cache = join(out, "cut");
  mkdirSync(cache, { recursive: true });
  const used = new Set<string>();
  const segments = shots.map(shot => {
    const raw = join(out, "raw", `${shot.clip}.mp4`);
    if (!existsSync(raw)) throw new Error(`No recording for "${shot.clip}": ${raw}. Record it with node tools/demo-reel/record.ts ${shot.clip}`);
    const length = duration(raw);
    const from = Math.max(0, shot.in ?? 0), to = Math.min(length, shot.out ?? length);
    if (!(to > from)) throw new Error(`${shot.clip}: out (${to}) must be after in (${from})`);
    const seconds = shot.seconds ?? to - from;
    const speed = (to - from) / seconds;
    const key = createHash("sha1").update(JSON.stringify([raw, statSync(raw).mtimeMs, from, to, seconds])).digest("hex").slice(0, 10);
    const file = join(cache, `${shot.clip}-${key}.mp4`);
    used.add(file);
    if (!existsSync(file)) {
      execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-ss", from.toFixed(3), "-to", to.toFixed(3), "-i", raw,
        "-vf", `setpts=PTS/${speed.toFixed(5)},fps=${FPS},scale=${W}:${H},format=yuv420p`, "-t", seconds.toFixed(3),
        "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-an", file]);
    }
    return { shot, file, seconds };
  });
  // Drop cached segments no shot uses any more.
  for (const name of readdirSync(cache)) if (!used.has(join(cache, name))) rmSync(join(cache, name));

  const reel = join(out, "reel.mp4");
  const inputs = segments.flatMap(segment => ["-i", segment.file]);
  const filters: string[] = [];
  let previous = "[0:v]", offset = 0, total = segments[0]!.seconds;
  const timeline: string[] = [`  0.0  ${segments[0]!.shot.clip}`];
  segments.slice(1).forEach((segment, index) => {
    const before = segments[index]!;
    // A fade cannot be longer than either shot it joins; 0 is a hard cut (a one-frame dissolve).
    const fade = Math.max(1 / FPS, Math.min(before.shot.fade ?? defaultFade, before.seconds / 2, segment.seconds / 2));
    offset += before.seconds - fade;
    total += segment.seconds - fade;
    const label = index === segments.length - 2 ? "[out]" : `[x${index}]`;
    filters.push(`${previous}[${index + 1}:v]xfade=transition=fade:duration=${fade.toFixed(3)}:offset=${offset.toFixed(3)}${label}`);
    previous = label;
    timeline.push(`${offset.toFixed(1).padStart(5)}  ${segment.shot.clip}`);
  });
  const args = segments.length === 1
    ? ["-i", segments[0]!.file, "-c", "copy"]
    : [...inputs, "-filter_complex", filters.join(";"), "-map", "[out]", "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-pix_fmt", "yuv420p", "-r", String(FPS)];
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args, "-movflags", "+faststart", reel]);
  console.log(timeline.join("\n"));
  console.log(`reel: ${reel} (${total.toFixed(2)} s)`);
  if (cut.target !== undefined && Math.abs(total - cut.target) > 0.05) console.warn(`  note: the cut is ${total.toFixed(2)} s, not the ${cut.target} s target`);
  return reel;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = resolve(process.env.OUT_DIR ?? "demo-reel");
  assemble(out, process.argv[2] ? resolve(process.argv[2]) : join(out, "edit.json"));
}
