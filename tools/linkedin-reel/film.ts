//   node tools/linkedin-reel/film.ts [shots...]       film into $WORK/takes/<shot>/ (JPEG frames + take.json)
//   STILL=1 node tools/linkedin-reel/film.ts ...      set up only and save one picture of each
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { launch, stage } from "./studio.ts";
import { shots as reel } from "./shots.ts";
import { showcase } from "./showcase.ts";

const shots = { ...reel, ...showcase };

const WORK = process.env.WORK ?? "/tmp/linkedin-reel";
const wanted = process.argv.slice(2), names = Object.keys(shots).filter(n => !wanted.length || wanted.some(w => n.includes(w)));
mkdirSync(join(WORK, "stills"), { recursive: true });
const browser = await launch();
await Promise.all(names.map(async name => {
  const shot = shots[name]!, s = await stage(browser, shot.seed, shot.view), began = Date.now();
  try {
    await shot.setup(s);
    if (process.env.STILL) { await s.page.screenshot({ path: join(WORK, "stills", `${name}.jpg`), type: "jpeg", quality: 85 }); console.log(`${name}: still, ${((Date.now() - began) / 1000).toFixed(0)} s`); return; }
    const set = Date.now(); await s.roll(join(WORK, "takes", name), { x: 820, y: 560 });
    if (shot.pointer === false) s.hidePointer(); await shot.action(s); const take = await s.cut();
    console.log(`${name}: ${take.frames} frames (${(take.frames / 60).toFixed(1)} s) in ${((Date.now() - set) / 1000).toFixed(0)} s`);
  } catch (error) { await s.cut().catch(() => {}); console.log(`${name} FAILED: ${String(error).slice(0, 400)}`); await s.page.screenshot({ path: join(WORK, "stills", `${name}-failed.jpg`), type: "jpeg", timeout: 5000 }).catch(() => {}); process.exitCode = 1; }
  await s.page.context().close();
}));
await browser.close();
