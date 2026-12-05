import { readFileSync } from "node:fs";
import { sgp4, twoline2satrec } from "satellite.js";
const dir = (process.argv[2] ?? "").replace(/\/?$/, "/");
if (!process.argv[2]) { console.error("usage: node tools/validation/sgp4-verification.ts <dir with SGP4-VER.TLE and tcppver.out>"); process.exit(2); }
const tles = readFileSync(dir + "SGP4-VER.TLE", "utf8").split(/\r?\n/);
const out = readFileSync(dir + "tcppver.out", "utf8").split(/\r?\n/);
const expected = new Map<string, number[][]>();
let current: number[][] | null = null;
for (const line of out) {
  const head = line.match(/^\s*(\d+)\s+xx/);
  if (head) { current = []; expected.set(String(Number(head[1])), current); continue; }
  const cells = line.trim().split(/\s+/).map(Number);
  if (current && cells.length >= 7 && cells.slice(0, 7).every(Number.isFinite)) current.push(cells.slice(0, 7));
}
let worstPos = 0, worstVel = 0, rows = 0, cases = 0, worstId = "";
const perCase: string[] = [];
for (let i = 0; i < tles.length; i++) {
  if (!tles[i]!.startsWith("1 ") || !tles[i + 1]?.startsWith("2 ")) continue;
  const l1 = tles[i]!, l2 = tles[i + 1]!.slice(0, 69);
  const id = String(Number(l1.slice(2, 7)));
  const rowsExpected = expected.get(id);
  if (!rowsExpected) { perCase.push(`${id}: no expected output`); continue; }
  const satrec = twoline2satrec(l1, l2);
  let pos = 0, vel = 0;
  for (const row of rowsExpected) {
    const r = sgp4(satrec, row[0]!);
    if (!r || typeof r !== "object" || !("position" in r) || !r.position) { perCase.push(`${id}: satellite.js failed at ${row[0]} min (error ${satrec.error})`); continue; }
    const p = r.position as { x: number; y: number; z: number }, v = r.velocity as { x: number; y: number; z: number };
    pos = Math.max(pos, Math.hypot(p.x - row[1]!, p.y - row[2]!, p.z - row[3]!) * 1000);
    vel = Math.max(vel, Math.hypot(v.x - row[4]!, v.y - row[5]!, v.z - row[6]!) * 1000);
    rows++;
  }
  cases++;
  if (pos > worstPos) { worstPos = pos; worstId = id; }
  worstVel = Math.max(worstVel, vel);
  if (pos > 1e-3) perCase.push(`${id}: max position diff ${pos.toFixed(4)} m, velocity ${vel.toExponential(2)} m/s`);
}
console.log(`SGP4 verification (Vallado SGP4-VER.TLE / tcppver.out): ${cases} satellites, ${rows} states`);
console.log(`worst position difference ${worstPos.toExponential(3)} m (sat ${worstId}), worst velocity ${worstVel.toExponential(3)} m/s`);
console.log(perCase.join("\n"));
