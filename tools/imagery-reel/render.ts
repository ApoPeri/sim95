// Renders the imagery reel's picture sequences with the app's own renderers, at film size:
//   node tools/imagery-reel/render.ts [shots...]      (STILL=1: one frame of each, to look at)
// Needs `npx vite --port 5199`. Frames go to $WORK/<shot>/00000.png.
import { chromium, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const WORK = process.env.WORK ?? "/tmp/imagery-reel", BASE = process.env.BASE ?? "http://localhost:5199", STILL = Boolean(process.env.STILL);
const mission = readFileSync("examples/synthetic-imagery.json", "utf8"), nei = readFileSync("examples/nei-spaceplane.json", "utf8");

/** Runs in the page. `plan` says what to draw; each finished frame is handed to `window.save`. */
async function draw({ plan, mission, nei }: { plan: any; mission: string; nei: string }): Promise<void> {
  const from = (path: string) => import(/* @vite-ignore */ path);
  const [{ ImagingClient }, optical, { fetchGround }, { parseMission }, sar, neiCode] = await Promise.all([from("/src/app/imaging/imaging-client.ts"), from("/src/core/imaging/optical.ts"), from("/src/app/imaging/map-source.ts"), from("/src/core/scenario/mission.ts"), from("/src/core/imaging/sar.ts"), from("/src/core/imaging/nei.ts")]);
  const RAD = Math.PI / 180, signal = new AbortController().signal, client = new ImagingClient(8);
  const keep = async (index: number, rgba: Uint8ClampedArray, width: number, height: number, name = "") => {
    const canvas = new OffscreenCanvas(width, height), pen = canvas.getContext("2d")!; pen.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer()); let text = "";
    for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
    await (window as any).save(name, index, btoa(text));
  };
  const each = plan.still !== undefined ? [plan.still] : Array.from({ length: plan.frames }, (_, i) => i);
  if (plan.kind === "nei") {
    const world = parseMission(nei), best = neiCode.findNeiOpportunity(world, "imager", "spaceplane", world.epochUnixS).timeUnixS;
    // Held in the photograph's pose while the line crosses, then one turn about its long axis and back.
    const scene = neiCode.neiSceneFromMission(world, "imager", "spaceplane", best), turn = (x: number) => { const k = Math.max(0, Math.min(1, x)); return 360 * k * k * k * (10 - 15 * k + 6 * k * k); };
    const look = (index: number) => ({ scene, model: { kind: "spaceplane", trackSun: true, options: { arrayBoom: "middle", noseCapM: 0.85, arraySweepRad: 0.14, payloadFinish: "matte" } }, frameSizePx: 276, oversample: 4, imageRotationRad: 196.5 * RAD, attitude: { yawRad: 0, pitchRad: 0, rollRad: (14 + turn((index - 45) / (plan.frames - 50))) * RAD }, cloudCover: 0, noiseSeed: index });
    const saves: Promise<void>[] = []; await client.neiClip(each.length, (k: number) => look(each[k]!), (k: number, image: any) => { const out = neiCode.neiToRgba(image, 8); saves.push(keep(each[k]!, out.rgba, out.width, out.height)); }, signal); await Promise.all(saves);
    return;
  }
  const world = parseMission(mission), [lat, lon, high = 0] = plan.place, center = { latitudeRad: lat * RAD, longitudeRad: lon * RAD, heightM: high };
  const at = Date.parse(plan.time) / 1000, viewAt = (t: number, sun?: any) => { const { sensorLocalM, illumination } = optical.opticalViewFromMission(world, { center }, plan.satellite ?? "optical-1", t, sun); return { sensorLocalM, illumination }; };
  if (plan.kind === "pass") {
    const frame = plan.widthM ? { widthM: plan.widthM, heightM: plan.widthM * 9 / 16 } : undefined, looks = each.map(i => viewAt(at + (plan.sunset ? 9 * 3 : plan.rate * (i / 30 - plan.frames / 60))));
    const sizeM = Math.max(...looks.map((v: any) => optical.sceneSideFor(v.sensorLocalM, frame))), cells = Math.min(1536, Math.round(sizeM / 0.4)), tiles = await fetchGround(center, sizeM, signal, 16);
    const options = (k: number) => { const i = each[k]!, k01 = i / (plan.frames - 1), sun = plan.sunset && { elevationRad: (15 - 31 * k01) * RAD, azimuthRad: (142 + 100 * k01) * RAD }, v = sun ? viewAt(at + 9 * 3, sun) : looks[k]!, range = Math.hypot(...(v.sensorLocalM as number[]));
      return { ...v, frame, maxPixels: 1920, seed: 1, noiseSeed: i, sensor: { ifovRad: plan.widthM / 1920 / range, apertureDiameterM: 1.1 * Math.max(1, range / 700e3) * 1.2, exposure: "auto", maxExposureGain: 5000 }, atmosphere: { visibilityKm: plan.visibilityKm ?? 60, cloudCover: 0, windSpeedMS: 5 } }; };
    // The display holds dusk at full brightness; on film it should fall with the light.
    const dusk = (j: number, stretch: any) => { if (!plan.sunset) return stretch; const el = 15 - 31 * each[j]! / (plan.frames - 1), x = Math.max(0, Math.min(1, (3 - el) / 8)), up = Math.max(0, Math.min(1, (-5 - el) / 3)); return { ...stretch, exposure: stretch.exposure * (1 - 0.62 * x * x * (3 - 2 * x) * (1 - up)) }; };
    const held = new Map<number, any>(), stretches: any[] = [], reach = 10; let saved: Promise<void>[] = [];
    await client.clip(each.length, async (k: number) => { const timeS = each[k]! / 30 + 1000; return { source: { key: `${sizeM}|${plan.still_traffic ? 0 : timeS}`, kind: "map", center, sizeM, cells, seed: 1, ground: tiles.ground, groundKey: tiles.key, timeS, anchorM: [0, 0] }, options: options(k) }; }, (k: number, image: any) => {
      held.set(k, image); stretches[k] = optical.opticalStretch(image);
      // A display stretch shared with the frames about each, so the brightness moves evenly. At sunset the light changes too fast to share one.
      for (const j of [...held.keys()]) { const near = []; let whole = true; for (let d = -reach; d <= reach; d += 1) if (j + d >= 0 && j + d < each.length) { if (stretches[j + d]) near.push(stretches[j + d]); else whole = false; } if (!whole) continue; const p = held.get(j); held.delete(j); saved.push(keep(each[j]!, optical.opticalToRgba(p, dusk(j, plan.sunset ? stretches[j] : optical.meanStretch(near))), p.width, p.height)); }
    }, signal);
    await Promise.all(saved);
  }
  if (plan.kind === "ground") {
    // One place seen by a camera and by a radar, both laid out north up on the same ground.
    // The next passes that suit each: high and by day for the camera, slanting for the radar.
    const seek = (id: string, low: number, high: number, day: boolean) => { let best = 0, most = low; for (let t = at; t < at + 6 * 86400; t += 10) { const { sensorLocalM: p, illumination } = optical.opticalViewFromMission(world, { center }, id, t), el = Math.asin(p[2] / Math.hypot(...(p as number[]))) / RAD; if (el > most && el < high && (!day || illumination.sunLocal[2] > 0.35)) { most = el; best = t; } } if (!best) throw new Error(`no pass of ${id}`); return best; };
    const v = viewAt(seek("optical-1", 40, 90, true)), radarS = seek("sar-tx", 15, 50, false), { sizeM } = plan, range = Math.hypot(...(v.sensorLocalM as number[])), source = { key: "optical", kind: plan.scene, center, sizeM, cells: 1536, seed: 3 };
    const image = await client.optical(source, { ...v, maxPixels: 1920, seed: 3, sensor: { ifovRad: sizeM / 1920 / range, apertureDiameterM: 2, exposure: "auto" }, atmosphere: { visibilityKm: 40, cloudCover: 0, windSpeedMS: 6 } });
    await keep(0, optical.opticalToRgba(image), image.width, image.height, "optical");
    for (const [n, ids] of [["sar-1", ["sar-tx"]], ["sar-2", ["sar-tx", "sar-rx-a"]], ["sar-3", ["sar-tx", "sar-rx-a", "sar-rx-b"]]] as const) {
      const pic = await client.sar({ ...source, key: "sar", cells: 1024 }, { mission: world, transmitterId: "sar-tx", receiverIds: ids, timeUnixS: radarS, systems: { transmitter: { bandwidthHz: 300e6 }, receiver: {} }, options: { crossRangeResolutionM: 0.8, windSpeedMS: 6, weighting: "hann", focus: "terrain", combine: "incoherent", thermalNoise: true } });
      await keep(0, sar.sarToRgba(pic.sigma0, pic.width, pic.height, -24, 6), pic.width, pic.height, n);
    }
  }
}

const CITY = { kind: "pass", place: [41.8835, -87.6275, 180], time: "2026-12-17T15:05:40Z", widthM: 760 };
const plans: Record<string, any> = {
  encounter: { kind: "nei", frames: 200 },
  city: { ...CITY, frames: 180, rate: 9 },
  // The same view as the city's last frame, while the Sun goes down behind it.
  hours: { ...CITY, frames: 240, rate: 0, sunset: true },
  port: { kind: "ground", frames: 1, scene: "port", place: [30.6, 32.32], time: "2026-12-06T00:00:00Z", sizeM: 900 },
};
const wanted = process.argv.slice(2), browser = await chromium.launch(), page: Page = await browser.newPage();
page.on("pageerror", e => console.log("page:", e.message));
let dir = ""; await page.exposeFunction("save", (name: string, index: number, data: string) => { const to = join(dir, name); mkdirSync(to, { recursive: true }); writeFileSync(join(to, `${String(index).padStart(5, "0")}.png`), Buffer.from(data, "base64")); });
await page.goto(`${BASE}/embed-demo/index.html`);
for (const [name, plan] of Object.entries(plans)) {
  if (wanted.length && !wanted.includes(name)) continue;
  dir = join(WORK, STILL ? "stills" : "", name); const began = Date.now();
  await page.evaluate(draw, { plan: { ...plan, ...(STILL ? { still: Math.floor(plan.frames * Number(process.env.AT ?? 0.5)) } : {}) }, mission, nei }); console.log(`${name}: ${((Date.now() - began) / 1000).toFixed(1)} s`);
}
await browser.close();
