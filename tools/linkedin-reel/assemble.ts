//   node tools/linkedin-reel/assemble.ts [reel|showcase]
// Cuts linkedin-reel/reel.mp4 from clips/ as edit.json says, or showcase.mp4 from showcase-clips/ as showcase.json says (seconds). No filming.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const DIR = "linkedin-reel", SHOWCASE = process.argv[2] === "showcase", CLIPS = SHOWCASE ? "showcase-clips" : "clips", OUT = `${DIR}/${SHOWCASE ? "showcase" : "reel"}.mp4`;
const { dissolve, fadeOut, cuts } = JSON.parse(readFileSync(`${DIR}/${SHOWCASE ? "showcase" : "edit"}.json`, "utf8")) as { dissolve: number; fadeOut: number; cuts: { clip: string; in: number; out: number }[] };
const trims = cuts.map((c, i) => `[${i}:v]trim=${c.in}:${c.out},setpts=PTS-STARTPTS,fps=60,settb=1/60[c${i}]`);
let length = cuts[0]!.out - cuts[0]!.in, last = "c0";
const joins = cuts.slice(1).map((c, i) => { const join = `[${last}][c${i + 1}]xfade=transition=fade:duration=${dissolve}:offset=${(length - dissolve).toFixed(3)}[x${i + 1}]`; last = `x${i + 1}`; length += c.out - c.in - dissolve; return join; });
const graph = [...trims, ...joins, `[${last}]${SHOWCASE ? "fade=t=in:d=0.8," : ""}fade=t=out:st=${(length - fadeOut).toFixed(3)}:d=${fadeOut},format=yuv420p[v]`].join(";");
const run = spawnSync("ffmpeg", ["-y", "-loglevel", "error", ...cuts.flatMap(c => ["-i", `${DIR}/${CLIPS}/${c.clip}.mp4`]), "-filter_complex", graph, "-map", "[v]", "-c:v", "libx264", "-preset", "fast", "-crf", "17", "-profile:v", "high", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-movflags", "+faststart", OUT], { stdio: "inherit" });
if (run.status) process.exit(run.status);
console.log(`${OUT}: ${length.toFixed(1)} s`);
