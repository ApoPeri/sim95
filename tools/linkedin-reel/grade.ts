//   RAW=<folder of ungraded clips> node tools/linkedin-reel/grade.ts [shots...]
// The showcase's look: deep blue-black shadows, a soft glow round lights and links, a vignette.
// Reads ungraded clips from RAW and writes linkedin-reel/showcase-clips/.
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

const RAW = process.env.RAW!, OUT = "linkedin-reel/showcase-clips", wanted = process.argv.slice(2);
mkdirSync(OUT, { recursive: true });
// The crop drops the embedded page's thin bottom border. Handles stay crisp: the shots that show them get the same colours without the glow.
const COLOUR = "crop=1904:1071:8:0,scale=1920:1080:flags=lanczos,format=gbrp,curves=all='0/0 0.09/0.028 0.3/0.27 0.65/0.72 1/1',colorbalance=rs=-0.02:bs=0.035:gm=0.01:bm=0.02", FINISH = "vignette=angle=PI/5.2,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p";
const CRISP = /^s[23]-/, PLAIN = `[0:v]${COLOUR},${FINISH}[v]`;
const GLOW = [
  `[0:v]${COLOUR},split=3[base][a][b]`,
  "[a]curves=all='0/0 0.25/0 0.6/0.5 1/1',scale=960:540,gblur=sigma=4,scale=1920:1080[near]",
  "[b]curves=all='0/0 0.25/0 0.6/0.5 1/1',scale=480:270,gblur=sigma=11,scale=1920:1080:flags=bicubic[wide]",
  "[base][near]blend=all_mode=screen:all_opacity=0.6[g]", `[g][wide]blend=all_mode=screen:all_opacity=0.5,${FINISH}[v]`,
].join(";");
const names = readdirSync(RAW).filter(n => n.endsWith(".mp4") && (!wanted.length || wanted.some(w => n.includes(w))));
await Promise.all(names.map(name => new Promise<void>((ok, no) => spawn("ffmpeg", ["-y", "-loglevel", "error", "-i", join(RAW, name), "-filter_complex", CRISP.test(name) ? PLAIN : GLOW, "-map", "[v]", "-c:v", "libx264", "-threads", "3", "-preset", "fast", "-crf", "15", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-movflags", "+faststart", join(OUT, name)], { stdio: "inherit" }).on("close", code => code ? no(new Error(`${name}: ffmpeg ${code}`)) : ok()))));
console.log(`${names.length} graded`);
