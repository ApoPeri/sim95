// The score, made from nothing but sine waves and noise: node tools/cinematic/score.ts
// writes cinematic/score.wav (48 kHz, stereo, 24 bit). Every cue below is a film second from shots.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const SR = 48000, LENGTH = 132, N = SR * LENGTH, TAU = Math.PI * 2;
/** The strings are most of the work: they are shared out among threads, everything else is the first one's. */
const HANDS = 6, me: number = isMainThread ? 0 : workerData; let bowed = 0, struck = 0;
const dry = [new Float32Array(N), new Float32Array(N)] as const, wet = [new Float32Array(N), new Float32Array(N)] as const;
let seed = 7; const rand = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12), clamp = (x: number) => Math.min(1, Math.max(0, x)), ease = (x: number) => { const t = clamp(x); return t * t * (3 - 2 * t); };
const env = (t: number, from: number, rise: number, hold: number, fall: number) => ease((t - from) / rise) * (1 - ease((t - from - rise - hold) / fall));
/** Linear knots: [second, value]. */
const line = (knots: number[][]) => (t: number) => { if (t <= knots[0]![0]!) return knots[0]![1]!; for (let i = 1; i < knots.length; i += 1) if (t < knots[i]![0]!) { const [a, x] = knots[i - 1]! as [number, number], [b, y] = knots[i]! as [number, number]; return x + (y - x) * (t - a) / (b - a); } return knots[knots.length - 1]![1]!; };
function lay(i: number, v: number, pan: number, send: number): void { const l = Math.cos((pan + 1) * Math.PI / 4) * v, r = Math.sin((pan + 1) * Math.PI / 4) * v; dry[0][i]! += l * (1 - send * 0.5); dry[1][i]! += r * (1 - send * 0.5); wet[0][i]! += l * send; wet[1][i]! += r * send; }

/** Bowed strings: several players a little out of tune, brighter as they play louder. */
function strings(midi: number, from: number, rise: number, hold: number, fall: number, gain: number, bright = 0.5, pan = 0): void {
  const turn = bowed++; if (turn % HANDS !== me) return; const kept = seed; seed = 1000 + turn * 7919; const f = hz(midi), players = 5, partials = Math.min(12, Math.floor(9000 / f)), end = Math.min(N, Math.floor((from + rise + hold + fall) * SR));
  for (let p = 0; p < players; p += 1) {
    const tune = f * 2 ** ((rand() - 0.5) * 15 / 1200), side = Math.max(-1, Math.min(1, pan + (p / (players - 1) - 0.5) * 1.3)), vib = 4.6 + rand() * 1.1, off = rand() * TAU, start = Math.floor(from * SR), wander = 0.10 + rand() * 0.17; let phase = rand();
    for (let i = start; i < end; i += 1) {
      const t = i / SR, e = env(t, from, rise, hold, fall); phase += tune * (1 + 0.0028 * Math.sin(TAU * vib * t + off) * clamp((t - from) / 2.5)) / SR; phase -= Math.floor(phase);
      const b = bright * (0.35 + 0.65 * e) * (1 + 0.18 * Math.sin(TAU * wander * t + off)), x = TAU * phase, c = 2 * Math.cos(x); let s1 = Math.sin(x), s0 = 0, w = 1, v = s1;
      for (let k = 2; k <= partials; k += 1) { const s = c * s1 - s0; s0 = s1; s1 = s; w *= b; if (w < 0.004) break; v += s * w / Math.sqrt(k) * 1.2; }
      lay(i, v * e * e * gain / players, side, 0.6);
    }
  }
  seed = kept;
}
/** A struck glass bell or felt piano, by its partials. */
function strike(midi: number, at: number, gain: number, pan: number, kind: "bell" | "felt" = "felt", length = kind === "bell" ? 6 : 4): void {
  if (struck++ % HANDS !== me) return;
  const f = hz(midi), set = kind === "bell" ? [[1, 1, 1], [2.0, 0.35, 0.7], [2.76, 0.28, 0.45], [5.4, 0.12, 0.22]] : [[1, 1, 1], [2.001, 0.42, 0.6], [3.004, 0.16, 0.4], [4.01, 0.08, 0.28], [5.03, 0.035, 0.2]], start = Math.floor(at * SR), n = Math.min(N - start, length * SR);
  for (let i = 0; i < n; i += 1) { const t = i / SR, a = Math.min(1, t / (kind === "bell" ? 0.003 : 0.009)) * ease((length - t) / 0.6); let v = 0; for (const [r, g, d] of set as number[][]) v += Math.sin(TAU * f * r! * t) * g! * Math.exp(-t * 3.2 / (length * 0.55 * d!)); lay(start + i, v * a * gain, pan, kind === "bell" ? 0.75 : 0.55); }
}
/** Deep drum: a falling sine. */
function drum(at: number, gain: number, low = 38): void { if (me) return; const start = Math.floor(at * SR), n = Math.min(N - start, 3 * SR); let phase = 0; for (let i = 0; i < n; i += 1) { const t = i / SR; phase += (low + 46 * Math.exp(-t * 22)) / SR; lay(start + i, Math.sin(TAU * phase) * Math.exp(-t * 2.3) * Math.min(1, t / 0.004) * gain, 0, 0.35); } }
function sub(midi: number, from: number, rise: number, hold: number, fall: number, level: number): void { if (me) return; const gain = level * 0.50, f = hz(midi), a = Math.floor(from * SR), b = Math.min(N, Math.floor((from + rise + hold + fall) * SR)); for (let i = a; i < b; i += 1) { const t = i / SR, e = env(t, from, rise, hold, fall), x = TAU * f * (t - from); lay(i, (Math.sin(x) + 0.22 * Math.sin(2 * x) + 0.07 * Math.sin(3 * x)) * e * gain, 0, 0.1); } }
/** Breath: noise through a band that moves, for swells and for the wind that is not there. */
function breath(from: number, rise: number, hold: number, fall: number, gain: number, low: number, high: number): void { if (me) return; for (const side of [-0.7, 0.7]) { let x = 0, y = 0; const a = Math.floor(from * SR), b = Math.min(N, Math.floor((from + rise + hold + fall) * SR)); for (let i = a; i < b; i += 1) { const t = i / SR, e = env(t, from, rise, hold, fall), f = 2 * Math.sin(Math.PI * (low + (high - low) * e) / SR); const h = (rand() * 2 - 1) - x - 0.7 * y; y += f * h; x += f * y; lay(i, y * e * gain * 0.4, side, 0.6); } } }

// D major throughout, leaning on its sixth and ninth; the eclipse falls to B minor and comes home.
const D = 38;
// 0 – 18  Night, then the Sun.
sub(D - 12, 0.3, 4, 6.4, 1.6, 0.16); breath(0, 5, 3, 4, 0.010, 200, 700);
strings(62, 0.8, 5, 4.4, 2, 0.055, 0.35, -0.3); strings(69, 2.8, 4.5, 3, 2, 0.050, 0.35, 0.3); strings(76, 5.2, 4, 1.8, 2, 0.040, 0.35, 0);
[[1.6, 81, -0.4], [4.1, 78, 0.4], [6.3, 76, -0.2], [8.2, 81, 0.3], [9.6, 85, 0.1]].forEach(([t, m, p]) => strike(m!, t!, 0.05, p!, "bell"));
breath(7.4, 4, 0.1, 2.6, 0.045, 300, 5200);
drum(11.5, 0.42, 36); sub(D - 12, 11.3, 0.35, 5, 5, 0.27);
[[50, 0.10, -0.2], [57, 0.095, 0.2], [62, 0.09, -0.4], [66, 0.085, 0.4], [69, 0.075, 0], [74, 0.060, -0.2], [78, 0.045, 0.3], [81, 0.030, 0]].forEach(([m, g, p]) => strings(m!, 9.9, 1.75, 2.6, 5.4, g!, 0.66, p));
[74, 78, 81, 86, 90].forEach((m, i) => strike(m, 11.5 + i * 0.075, 0.055, -0.5 + i * 0.25, "bell"));

// 17 – 41  The years. Chords of about five seconds; a pulse that thickens with the traffic overhead.
const years: [number, number, number[]][] = [[17.6, 35, [54, 59, 62, 66]], [22.4, 31, [55, 59, 62, 66]], [27.2, 38, [57, 62, 66, 69]], [32.0, 33, [57, 61, 64, 69]], [36.8, 31, [59, 62, 66, 71, 74]]];
years.forEach(([at, bass, chord], i) => { const g = 0.045 + i * 0.011; sub(bass - (bass > 34 ? 12 : 0) + (bass < 32 ? 0 : 0), at, 1, 3.9, 1.9, 0.13 + i * 0.022); chord.forEach((m, k) => strings(m, at - 0.4, 1.6, 2.6, 2.4, g, 0.4 + i * 0.07, (k / (chord.length - 1) - 0.5) * 1.2)); });
// One soft note for each early satellite, then too many to count.
const scale = [62, 64, 66, 69, 71, 74, 76, 78, 81, 83, 86, 88, 90];
for (let t = 17.9; t < 40.8;) { const k = (t - 17.9) / 17, dense = 1.25 * (1 - ease(k)) + 0.085; strike(scale[Math.floor(rand() * (5 + 8 * clamp(k * 1.3)))]! + (rand() < 0.2 * k ? 12 : 0), t, (0.046 - 0.024 * clamp(k)) * (0.6 + 0.6 * rand()) * (1 - ease((t - 38.5) / 2.5)), rand() * 1.8 - 0.9, "bell", 3.5); t += dense * (0.7 + 0.6 * rand()); }
for (let t = 27.2, i = 0; t < 40.4; t += 0.6, i += 1) drum(t, (i % 4 === 0 ? 0.20 : 0.09) * ease((t - 26.6) / 8), i % 4 === 0 ? 40 : 52);
breath(32.5, 6.5, 0.4, 3, 0.036, 400, 4200); drum(36.8, 0.36, 36);

// 41 – 58  The web: sixteenth notes handed from one side to the other, like the traffic they carry.
const web: [number, number, number[]][] = [[41.6, 35, [59, 62, 66, 69]], [46.4, 31, [55, 59, 62, 69]], [51.2, 38, [57, 62, 66, 73]], [56.0, 33, [57, 61, 64, 71]]];
web.forEach(([at, bass, chord], i) => { const long = i === 3 ? 0.4 : 3.2; sub(bass - (bass > 34 ? 12 : 0), at, 0.5, long + 0.8, 1.8, 0.17); chord.forEach((m, k) => strings(m, at - 0.3, 1.1, long, 2, 0.050, 0.42, (k / 3 - 0.5) * 1.2));
  for (let s = 0; s < 32; s += 1) { const t = at + s * 0.15; if (t > 57.8) break; const m = chord[[0, 2, 1, 3, 2, 3, 1, 2][s % 8]!]! + (s % 16 > 9 ? 24 : 12), g = 0.052 * ease((t - 41) / 3) * (1 - ease((t - 56) / 1.8)) * (s % 4 === 0 ? 1.25 : 0.8); strike(m, t, g, Math.sin(t * 1.9) * 0.8, "felt", 1.6); } });
for (let t = 44; t < 57; t += 1.2) drum(t, 0.17, 42); drum(45.6, 0.30, 38);
[[45.6, 74], [46.4, 76], [47.2, 78], [48.8, 81], [51.2, 78], [52.4, 76], [53.6, 81]].forEach(([t, m]) => strike(m!, t!, 0.075, 0, "bell", 5));

// 57.5 – 75  The spiral: one figure climbing, slower and wider as the orbit grows; then arrival.
{ const climb = [50, 57, 62, 64, 66, 69, 74, 76, 78, 81]; let t = 58.0, i = 0; while (t < 71.6) { const k = (t - 58) / 13.6, m = climb[i % climb.length]! + 12 * Math.floor(k * 1.7); strike(m, t, 0.060 * ease((t - 57.6) / 1.5) * (1 - 0.35 * k), Math.sin(i * 0.63) * 0.75, "felt", 3); t += 0.15 + 0.20 * ease(k * 1.1); i += 1; } }
sub(D - 12, 57.6, 2, 9, 3, 0.17); [[57, -0.4], [62, 0.4], [64, 0]].forEach(([m, p]) => strings(m!, 58.5, 4, 4, 4, 0.052, 0.4, p));
[[55, -0.3], [59, 0.3], [66, 0], [69, 0.4]].forEach(([m, p]) => strings(m!, 65.4, 3, 2.6, 3, 0.062, 0.5, p)); sub(31, 65.6, 2, 3.4, 2, 0.16);
breath(67.4, 3.4, 0.1, 2, 0.034, 300, 4600); drum(71.2, 0.32, 36); sub(D - 12, 70.9, 0.6, 3, 3, 0.21);
[50, 57, 62, 66, 69, 76].forEach((m, k) => strings(m, 70, 1.4, 2.6, 3, 0.064, 0.55, (k / 5 - 0.5) * 1.3)); [74, 81, 86].forEach((m, k) => strike(m, 71.2 + k * 0.12, 0.06, k * 0.5 - 0.5, "bell"));

// 74 – 88  The threads: overlapping voices, each entering as its orbit is drawn.
const voices: [number, number, number][] = [[74.4, 66, -0.6], [75.55, 69, 0.5], [76.7, 71, -0.2], [77.85, 74, 0.6], [79.0, 78, 0]];
voices.forEach(([at, m, p]) => { strings(m, at, 2.2, 86 - at - 1.5, 3, 0.052, 0.45, p); strike(m + 12, at, 0.055, p, "bell"); });
sub(31, 74.4, 2, 4, 2, 0.17); sub(33, 80.2, 1.5, 2, 1.5, 0.17); sub(35 - 12 + 12, 83.6, 1, 1.4, 3, 0.15); [55, 62].forEach(m => strings(m, 74.4, 2, 4, 2, 0.06, 0.4)); [57, 64].forEach(m => strings(m, 80.0, 1.5, 2, 2, 0.06, 0.45)); [59, 62].forEach(m => strings(m, 83.4, 1.2, 1.6, 3, 0.062, 0.45));
for (let i = 0; i < 46; i += 1) strike(scale[(i * 5) % 13]! + 12, 77.5 + i * 0.19, 0.022 * Math.sin(Math.PI * (i + 0.5) / 46), Math.sin(i * 1.7) * 0.9, "bell", 3);

// 87 – 103  Earthrise: a few notes with room round them, and the theme.
const theme: [number, number, number][] = [[88.2, 69, 0.13], [89.4, 74, 0.13], [90.6, 78, 0.14], [92.4, 76, 0.13], [93.6, 74, 0.12], [94.8, 81, 0.15], [97.2, 78, 0.13], [98.4, 76, 0.12], [99.6, 74, 0.12], [101.0, 71, 0.10]];
theme.forEach(([t, m, g], i) => { strike(m, t, g * 0.8, -0.1 + 0.2 * (i % 2), "felt", 6); strike(m - 12, t, g * 0.35, 0, "felt", 6); });
sub(D - 12, 88, 2.5, 3, 2, 0.14); sub(31, 93, 1.5, 3, 2, 0.15); sub(33, 97.2, 1.2, 2, 2, 0.14); ([[88, [57, 62, 66], 4], [93, [59, 62, 67], 3.4], [97.2, [57, 61, 64], 2.6]] as [number, number[], number][]).forEach(([t, c, h]) => c.forEach((m, k) => strings(m, t, 2.2, h - 1, 2.8, 0.044, 0.36, k * 0.5 - 0.5)));
[74, 81].forEach((m, k) => strings(m, 93.4, 2.4, 3.6, 4, 0.034, 0.4, k - 0.5));

// 102 – 110  The light goes. B minor, thinning to one held note as the Sun is covered (109.8).
sub(35 - 12, 101.8, 3, 3, 3, 0.17); strings(59, 101.8, 3, 2.6, 3, 0.05, 0.34, -0.3); strings(66, 102.8, 3, 2.2, 3, 0.044, 0.34, 0.3); strings(74, 103.8, 3, 3.6, 3.4, 0.034, 0.3, 0); breath(105.5, 4, 0.1, 1.6, 0.016, 200, 1600);
[[103.2, 78], [105.4, 74], [107.6, 71]].forEach(([t, m]) => strike(m!, t!, 0.05, 0, "bell", 6));

// 111.6 –  The ring: every sunrise and every sunset on Earth, at once.
breath(109.9, 1.9, 0.1, 3, 0.022, 200, 3000); drum(111.8, 0.34, 32); sub(D - 12, 111.6, 1.4, 7, 3, 0.27);
[50, 57, 62, 66, 69, 74, 76].forEach((m, k) => strings(m, 111.2, 2.6, 5.2, 4, 0.080 - k * 0.004, 0.58, (k / 6 - 0.5) * 1.4)); [81, 86, 90].forEach((m, k) => strings(m, 113, 3, 4, 4, 0.030, 0.45, k * 0.7 - 0.7));
sub(31, 119.4, 1.6, 2.6, 2.4, 0.24); [47, 55, 59, 62, 66, 71, 78].forEach((m, k) => strings(m, 118.8, 1.8, 3.6, 3.4, 0.068, 0.52, (k / 6 - 0.5) * 1.4));
sub(D - 12, 122.9, 1.6, 3.2, 4, 0.25); [50, 57, 62, 66, 69, 74, 78, 81].forEach((m, k) => strings(m, 122.7, 1.6, 2.4, 5, 0.066, 0.5, (k / 7 - 0.5) * 1.4));
[[112, 69], [113.2, 74], [114.4, 78], [116.2, 76], [117.4, 74], [118.6, 81], [121, 83], [122.2, 81], [123.4, 78], [124.8, 86]].forEach(([t, m]) => { strike(m!, t!, 0.085, 0.15, "felt", 6); strike(m! + 12, t!, 0.028, -0.3, "bell", 6); });
[[126.4, 81], [127.6, 78], [128.8, 74]].forEach(([t, m]) => strike(m!, t!, 0.05, 0, "bell", 3.2));

if (!isMainThread) { parentPort!.postMessage([...dry, ...wet]); process.exit(0); }
await Promise.all(Array.from({ length: HANDS - 1 }, (_, i) => new Promise<void>((ok, no) => { const w = new Worker(new URL(import.meta.url), { workerData: i + 1 }); w.on("error", no); w.on("message", (parts: Float32Array[]) => { [...dry, ...wet].forEach((c, k) => { const p = parts[k]!; for (let n = 0; n < N; n += 1) c[n]! += p[n]!; }); ok(); }); })));

// The hall: eight delay lines fed back through a Hadamard mix, damped at the top, about five seconds long.
{ const sizes = [1777, 2137, 2531, 2953, 3407, 3821, 4337, 4801].map(x => Math.round(x * 1.45)), lines = sizes.map(n => new Float32Array(n)), low = new Float64Array(8), at = new Int32Array(8), gain = sizes.map(n => 10 ** (-3 * n / SR / 5.2)), out = new Float64Array(8), pre = Math.floor(0.028 * SR);
  for (let i = 0; i < N; i += 1) {
    const l = i >= pre ? wet[0][i - pre]! : 0, r = i >= pre ? wet[1][i - pre]! : 0; for (let k = 0; k < 8; k += 1) { low[k]! += 0.42 * (lines[k]![at[k]!]! - low[k]!); out[k] = low[k]! * gain[k]!; }
    for (let h = 1; h < 8; h *= 2) for (let k = 0; k < 8; k += 1) if (!(k & h)) { const a = out[k]!, b = out[k | h]!; out[k] = (a + b) * Math.SQRT1_2; out[k | h] = (a - b) * Math.SQRT1_2; }
    for (let k = 0; k < 8; k += 1) { lines[k]![at[k]!] = out[k]! + (k % 2 ? r : l) * 0.36; at[k] = (at[k]! + 1) % sizes[k]!; }
    dry[0][i]! += (low[0]! + low[2]! - low[4]! + low[6]!) * 0.62; dry[1][i]! += (low[1]! - low[3]! + low[5]! + low[7]!) * 0.62;
  } }
// Master: remove the unheard bottom, set the level, round off the rare peak, and end with the picture.
const swell = line([[0, 0.8], [9.5, 0.8], [11.6, 1.15], [17, 0.85], [24, 0.8], [40, 1.1], [44, 0.85], [66, 0.85], [71.5, 1.05], [84, 1], [88, 0.8], [101, 0.8], [109, 0.55], [111.7, 1.1], [128.5, 1.1], [131.8, 0], [132, 0]]); let top = 0;
for (const c of dry) { let x = 0, y = 0; for (let i = 0; i < N; i += 1) { const v = c[i]!; y = v - x + 0.9975 * y; x = v; c[i] = y; top = Math.max(top, Math.abs(y)); } }
const drive = 1.45 / top, bytes = Buffer.alloc(44 + N * 6); let peak = 0, sum = 0;
bytes.write("RIFF", 0); bytes.writeUInt32LE(36 + N * 6, 4); bytes.write("WAVEfmt ", 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22); bytes.writeUInt32LE(SR, 24); bytes.writeUInt32LE(SR * 6, 28); bytes.writeUInt16LE(6, 32); bytes.writeUInt16LE(24, 34); bytes.write("data", 36); bytes.writeUInt32LE(N * 6, 40);
for (let i = 0; i < N; i += 1) for (let c = 0; c < 2; c += 1) { const v = Math.tanh(dry[c]![i]! * drive) * 0.93 * swell(i / SR); peak = Math.max(peak, Math.abs(v)); sum += v * v; bytes.writeIntLE(Math.round(v * 8388607), 44 + (i * 2 + c) * 3, 3); }
mkdirSync("cinematic", { recursive: true }); writeFileSync("cinematic/score.wav", bytes); console.log(`cinematic/score.wav: peak ${(20 * Math.log10(peak)).toFixed(1)} dBFS, rms ${(10 * Math.log10(sum / N / 2)).toFixed(1)} dBFS`);
