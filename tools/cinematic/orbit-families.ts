// Whole families of Earth–Moon periodic orbits, walked member by member from the ones the demo
// reel solves for: each is corrected to periodicity in the simulator's three-body dynamics
// (src/core/environment/cr3bp.ts), then starts the search for the next.
//   node tools/cinematic/orbit-families.ts     writes cinematic/.cache/families.json
import { writeFileSync } from "node:fs";
import { cr3bpDerivative, EARTH_MOON_MU } from "../../src/core/environment/cr3bp.ts";
import { cislunarOrbits } from "../demo-reel/cislunar-orbits.ts";

const f = cr3bpDerivative(EARTH_MOON_MU), k = [0, 1, 2, 3].map(() => new Float64Array(6)), tmp = new Float64Array(6);
function step(y: Float64Array, h: number): Float64Array { f(0, y, k[0]!); for (const [i, c] of [[1, 0.5], [2, 0.5], [3, 1]] as const) { for (let j = 0; j < 6; j += 1) tmp[j] = y[j]! + h * c * k[i - 1]![j]!; f(0, tmp, k[i]!); } return y.map((v, j) => v + h / 6 * (k[0]![j]! + 2 * k[1]![j]! + 2 * k[2]![j]! + k[3]![j]!)); }
function half(start: number[]): { end: Float64Array; t: number } | null {
  let y: Float64Array<ArrayBufferLike> = Float64Array.from(start), t = 0; const h = 5e-4;
  for (let i = 0; i < 12000; i += 1) { const n = step(y, h); if (t > 0.05 && Math.sign(n[1]!) !== Math.sign(y[1]!)) { let a = 0, b = h; for (let q = 0; q < 40; q += 1) { const m = (a + b) / 2; if (Math.sign(step(y, m)[1]!) === Math.sign(y[1]!)) a = m; else b = m; } return { end: step(y, a), t: t + a }; } y = n; t += h; }
  return null;
}
function correct(guess: number[], free: readonly number[]): { state: number[]; period: number } | null {
  const s = [...guess], planar = free.length === 1, miss = (q: number[]) => { const r = half(q); return r && (planar ? [r.end[3]!] : [r.end[3]!, r.end[5]!]); };
  for (let i = 0; i < 25; i += 1) {
    const r = miss(s); if (!r) return null; if (Math.max(...r.map(Math.abs)) < 1e-9) return { state: s, period: 2 * half(s)!.t };
    const d = 1e-7, J = free.map(j => { const q = [...s]; q[j]! += d; const e = miss(q); return e ? e.map((v, i2) => (v - r[i2]!) / d) : null; }); if (J.some(c => !c)) return null;
    if (planar) s[free[0]!]! -= r[0]! / J[0]![0]!; else { const [a, c] = J[0]! as [number, number], [b, e] = J[1]! as [number, number], det = a * e - b * c; s[free[0]!]! -= (e * r[0]! - b * r[1]!) / det; s[free[1]!]! -= (a * r[1]! - c * r[0]!) / det; }
    if (!s.every(Number.isFinite) || Math.abs(s[4]!) > 3) return null;
  }
  return null;
}
const seeds = Object.fromEntries(cislunarOrbits().map(o => [o.id, o.state as number[]]));
const plans = [
  { id: "l2", seed: "nrho", index: 0, by: 0.0065, count: 26, free: [2, 4] }, { id: "l1", seed: "l1-halo", index: 2, by: 0.011, count: 14, free: [0, 4] }, { id: "l1", seed: "l1-halo", index: 2, by: -0.012, count: 7, free: [0, 4] },
  { id: "dro", seed: "dro", index: 0, by: 0.012, count: 9, free: [4] }, { id: "dro", seed: "dro", index: 0, by: -0.014, count: 8, free: [4] },
] as const;
const out: { family: string; order: number; period: number; points: number[][] }[] = [], seen = new Set<string>();
for (const plan of plans) {
  let last: number[] | null = null, before: number[] | null = null; let made = 0;
  for (let n = 0; n < plan.count; n += 1) {
    const guess: number[] = last && before ? last.map((v, i) => 2 * v - before![i]!) : [...(last ?? seeds[plan.seed]!)]; guess[plan.index] = seeds[plan.seed]![plan.index]! + n * plan.by;
    const r = correct(guess, plan.free); if (!r || r.period > 8 || (last && Math.hypot(...r.state.map((v, i) => v - last![i]!)) > 0.25)) break;
    before = last; last = r.state; const key = `${plan.id}${r.state[plan.index]!.toFixed(5)}`; if (seen.has(key)) continue; seen.add(key); made += 1;
    const N = 420, sub = Math.ceil(r.period / N / 4e-4), points: number[][] = []; let y: Float64Array<ArrayBufferLike> = Float64Array.from(r.state); for (let i = 0; i <= N; i += 1) { points.push(Array.from(y, v => +v.toFixed(6))); for (let j = 0; j < sub; j += 1) y = step(y, r.period / N / sub); }
    const gap = Math.hypot(...points[0]!.slice(0, 3).map((v, i) => v - points[N]![i]!)); if (gap > 0.004) { console.log(`${plan.id} member ${n} opens by ${(gap * 384400).toFixed(0)} km, left out`); continue; }
    out.push({ family: plan.id, order: plan.by > 0 ? n : -n, period: r.period, points });
  }
  console.log(`${plan.id} ${plan.by > 0 ? "+" : "−"}: ${made} members, last ${last?.map(v => v.toFixed(3)).join(" ")}`);
}
writeFileSync("cinematic/.cache/families.json", JSON.stringify(out)); console.log(`${out.length} orbits`);
