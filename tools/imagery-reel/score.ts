// The imagery reel's music: node tools/imagery-reel/score.ts writes imagery-reel/score.mid, then
// plays that file on five small instruments made here into imagery-reel/score.wav.
//
// 11/8, an eighth every 0.2 s, so a bar is 2.2 s and every cut falls on a bar line. The tune is
// heard first on a plucked string (the real picture), answered note for note by a synthetic reed
// (the simulated one), and played by both together at the end.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const STEP = 0.2, BAR = 11, OUT = "imagery-reel", TPQ = 480, TICKS = TPQ / 2; // an eighth is 240 ticks; quarter = 0.4 s
type Part = "string" | "reedL" | "reedR" | "glass" | "drum";
const PARTS: Record<Part, { channel: number; program: number; name: string }> = { string: { channel: 0, program: 24, name: "Plucked string" }, reedL: { channel: 1, program: 71, name: "Reed left" }, reedR: { channel: 2, program: 71, name: "Reed right" }, glass: { channel: 3, program: 89, name: "Glass" }, drum: { channel: 9, program: 0, name: "Hand drum and wood" } };
interface Note { part: Part; at: number; long: number; key: number; vel: number }
const notes: Note[] = [], add = (part: Part, at: number, long: number, key: number, vel: number) => notes.push({ part, at, long, key, vel: Math.max(1, Math.min(127, Math.round(vel))) });
let seed = 41; const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };

/** The tune, two bars: [eighth, length, key]. F, with a raised fourth and a flat seventh. */
const TUNE: readonly (readonly [number, number, number])[] = [[0, 3, 53], [3, 1, 59], [4, 2, 57], [6, 1, 63], [7, 4, 62], [11, 2, 60], [13, 1, 57], [14, 3, 59], [17, 2, 55], [19, 1, 51], [20, 2.6, 53]];
const tune = (part: Part, bar: number, up: number, vel: number, stretch = 1, from = 0, to = 99) => TUNE.forEach(([s, l, k], i) => { if (i >= from && i < to) add(part, bar * BAR + s * stretch, l * stretch * 0.95, k + up, vel + (s % 11 === 0 ? 10 : 0) + rand() * 8 - 4); });
/** Five bars before the harmony comes round, against sections of two, three and four. */
const GROUND: readonly { root: number; set: readonly number[] }[] = [{ root: 29, set: [57, 59, 63, 67] }, { root: 29, set: [55, 59, 62, 69] }, { root: 37, set: [53, 59, 63, 67] }, { root: 31, set: [57, 59, 65, 69] }, { root: 39, set: [55, 60, 62, 69] }];
const LEFT = [0, 3, 5, 8, 10], RIGHT = [1, 2, 4, 6, 7, 9]; let turnL = 0, turnR = 0;
/** One line shared out between two players: neither has all of it. */
function hocket(bar: number, vel: number, up = 0, sides = "LR"): void { const g = GROUND[bar % 5]!; if (sides.includes("L")) for (const s of LEFT) add("reedL", bar * BAR + s, 0.55, g.set[turnL++ % 4]! + up, vel + (s === 0 || s === 8 ? 12 : 0)); if (sides.includes("R")) for (const s of RIGHT) add("reedR", bar * BAR + s, 0.5, g.set[(turnR++ * 3 + 1) % 4]! + up + (s === 7 ? 12 : 0), vel - 6 + (s === 4 ? 12 : 0)); }
const bass = (bar: number, vel: number, busy = false) => { const { root } = GROUND[bar % 5]!; add("string", bar * BAR, 3.5, root + 12, vel); add("string", bar * BAR + 7, 2.5, root + (busy ? 19 : 24), vel - 14); if (busy) add("string", bar * BAR + 4, 1, root + 22, vel - 20); };
const LOW = 41, SLAP = 45, WOOD = 76, TICK = 77;
const hands = (bar: number, vel: number, full = true) => { add("drum", bar * BAR, 0.5, LOW, vel); add("drum", bar * BAR + 7, 0.5, LOW, vel - 16); add("drum", bar * BAR + 4, 0.3, WOOD, vel - 26); add("drum", bar * BAR + 9, 0.3, TICK, vel - 30); if (full) { add("drum", bar * BAR + 2.5, 0.3, TICK, vel - 44); add("drum", bar * BAR + 6, 0.3, SLAP, vel - 30); add("drum", bar * BAR + 10.5, 0.3, TICK, vel - 40); } };

// 0 – 5   The photograph, then its double.
tune("string", 0, 0, 92); add("glass", 0, 20, 77, 26);
tune("reedL", 2, 12, 80); add("string", 22, 6, 41, 60); add("string", 33, 6, 37, 52);
tune("string", 4, 12, 58, 1, 0, 5); hocket(4, 44, 12, "R");
// 5 – 11  The city; the Sun goes round (from bar 7.7) and the players leave one by one.
for (let b = 5; b < 11; b += 1) { bass(b, b < 9 ? 90 : 72, b < 8); if (b < 10) hocket(b, b < 9 ? 66 : 46, 12, b < 9 ? "LR" : "L"); if (b < 9) hands(b, 88, b > 5); }
tune("string", 6, 24, 60); [[8, 79], [9, 75], [10, 81]].forEach(([b, k]) => add("glass", b! * BAR, 14, k!, 46)); add("glass", 9 * BAR + 5, 14, 71, 40);
// 11 – 14 Night, and the way home: long string notes, one for each hop.
[[11, 0, 41, 6], [11, 6, 53, 5], [12, 0, 49, 6], [12, 7, 59, 5], [13, 0, 43, 5], [13, 4, 57, 4], [13, 8, 63, 4]].forEach(([b, s, k, l]) => add("string", b! * BAR + s!, l!, k!, 84)); [[11, 77], [12, 83], [13, 81]].forEach(([b, k]) => add("glass", b! * BAR, 12, k!, 52)); for (const s of [3, 7, 14, 18, 25, 29, 31, 32]) add("drum", 11 * BAR + s, 0.3, TICK, 46);
// 14 – 17 Every pass at once: the line again, quicker to answer itself.
for (let b = 14; b < 17; b += 1) { bass(b, 92, true); hocket(b, 70, b === 16 ? 12 : 0); hands(b, 92); for (let k = 0; k < 4 * (b - 13); k += 1) add("reedR", b * BAR + rand() * 10.5, 0.3, GROUND[b % 5]!.set[Math.floor(rand() * 4)]! + 24, 34 + rand() * 14); }
// 17 – 19 Coverage: the tune at half speed under everything.
TUNE.slice(0, 6).forEach(([s, l, k]) => add("string", 17 * BAR + s * 2, l * 1.9, k - 12, 104)); for (let b = 17; b < 19; b += 1) { hocket(b, 62, 12); hands(b, 84); }
// 19 – 22 Port: by camera; then radar, with one receiver, then three.
bass(19, 84); add("glass", 19 * BAR, 10, 79, 44); hocket(19, 50, 0, "L");
for (let b = 20; b < 22; b += 1) { for (const s of [0, 3, 4, 7, 9]) add("drum", b * BAR + s, 0.3, s % 2 ? TICK : WOOD, 76); for (let k = 0; k < 22; k += 1) if (rand() < 0.55) add("drum", b * BAR + k / 2, 0.2, TICK, 28 + rand() * 24); add("string", b * BAR, 5, b === 20 ? 37 : 39, 86); if (b === 21) { hocket(b, 54, 12, "L"); add("reedR", b * BAR + 4, 0.6, 74, 56); add("reedR", b * BAR + 8, 0.6, 81, 60); } }
// 22 – 26 Everything the program does: the tune in both, four eighths apart.
for (let b = 22; b < 26; b += 1) { bass(b, 92, b % 2 === 0); hocket(b, 56, b % 2 ? 0 : 12, b < 25 ? "LR" : "L"); if (b < 25) hands(b, 92); }
tune("string", 22, 12, 88); TUNE.forEach(([s, l, k]) => add("reedL", 22 * BAR + 4 + s, l * 0.95, k + 24, 62)); tune("string", 24, 12, 80, 1, 0, 8); add("glass", 24 * BAR, 20, 83, 46);
// 26 – 28 The pair again, and the two players in step.
tune("string", 26, 0, 94, 1, 0, 9); tune("reedL", 26, 12, 74, 1, 0, 9); [[41, 100], [53, 84], [60, 72], [67, 66], [69, 58]].forEach(([k, v], i) => add("string", 26 * BAR + 20 + i * 0.12, 9, k!, v!)); add("reedL", 26 * BAR + 20, 5, 65, 50); add("reedR", 26 * BAR + 20, 5, 72, 40); add("glass", 26 * BAR + 20, 9, 79, 40);

// --- The MIDI file ---
const vlq = (n: number): number[] => { const out = [n & 127]; while ((n >>= 7) > 0) out.unshift((n & 127) | 128); return out; };
const chunk = (id: string, body: number[]) => Buffer.concat([Buffer.from(id), Buffer.from([body.length >>> 24, (body.length >>> 16) & 255, (body.length >>> 8) & 255, body.length & 255]), Buffer.from(body)]);
const label = (text: string) => [0, 0xff, 3, text.length, ...Buffer.from(text)];
const tracks = [chunk("MTrk", [...label("Imagery reel"), 0, 0xff, 0x51, 3, 0x06, 0x1a, 0x80, 0, 0xff, 0x58, 4, 11, 3, 24, 8, 0, 0xff, 0x2f, 0])]; // 400,000 µs a quarter, 11/8
for (const part of Object.keys(PARTS) as Part[]) {
  const { channel, program, name } = PARTS[part], events = notes.filter(n => n.part === part).flatMap(n => { const on = Math.round(n.at * TICKS); return [[on, 0x90 | channel, n.key, n.vel], [Math.max(on + 1, Math.round((n.at + n.long) * TICKS) - 1), 0x80 | channel, n.key, 0]]; }).sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!);
  const body = [...label(name), 0, 0xc0 | channel, program]; let now = 0; for (const [t, ...data] of events) { body.push(...vlq(t! - now), ...data); now = t!; } tracks.push(chunk("MTrk", [...body, 0, 0xff, 0x2f, 0]));
}
mkdirSync(OUT, { recursive: true }); writeFileSync(`${OUT}/score.mid`, Buffer.concat([Buffer.from("MThd"), Buffer.from([0, 0, 0, 6, 0, 1, 0, tracks.length, TPQ >> 8, TPQ & 255]), ...tracks]));

// --- And back: what is heard is what the file says ---
const file = readFileSync(`${OUT}/score.mid`), heard: { channel: number; key: number; vel: number; from: number; to: number }[] = [];
for (let p = 14; p < file.length;) { const end = p + 8 + file.readUInt32BE(p + 4); let i = p + 8, t = 0; const open = new Map<number, typeof heard[number][]>(); while (i < end) { let d = 0, byte; do { byte = file[i++]!; d = (d << 7) | (byte & 127); } while (byte & 128); t += d; const status = file[i++]!; if (status === 0xff) { i += 2 + file[i + 1]!; continue; } if ((status & 0xf0) === 0xc0) { i += 1; continue; } const key = file[i++]!, vel = file[i++]!, s = t / TICKS * STEP; if ((status & 0xf0) === 0x90) { const n = { channel: status & 15, key, vel, from: s, to: s }; heard.push(n); open.set(key, [...open.get(key) ?? [], n]); } else { const n = open.get(key)?.shift(); if (n) n.to = s; } } p = end; }

const SR = 48000, LENGTH = 63.6, N = Math.ceil(SR * LENGTH), dry = [new Float32Array(N), new Float32Array(N)], wet = [new Float32Array(N), new Float32Array(N)], hz = (k: number) => 440 * 2 ** ((k - 69) / 12);
const lay = (i: number, v: number, pan: number, send: number) => { if (i < 0 || i >= N) return; const l = Math.cos((pan + 1) * Math.PI / 4) * v, r = Math.sin((pan + 1) * Math.PI / 4) * v; dry[0]![i]! += l; dry[1]![i]! += r; wet[0]![i]! += l * send; wet[1]![i]! += r * send; };
/** A string plucked near its end: a delay line that dulls as it rings, damped when the finger lifts. */
function string(k: number, from: number, to: number, v: number): void {
  const f = hz(k), period = SR / f - 0.5, size = Math.floor(period), part = period - size, line = new Float32Array(size + 2), pick = Math.max(2, Math.floor(size * 0.19)), hard = 0.25 + 0.6 * v; let low = 0;
  for (let i = 0; i < size; i += 1) { low += hard * ((rand() * 2 - 1) - low); line[i] = low; } const raw = line.slice(); for (let i = 0; i < size; i += 1) line[i] = raw[i]! - raw[(i + pick) % size]! * 0.85;
  const start = Math.floor(from * SR), ring = 0.99945 ** (110 / Math.max(60, f)) , off = (to - from) * SR, pan = (k - 55) / 60; let at = 0, last = 0, warm = 0;
  for (let i = 0; i < SR * 5 && start + i < N; i += 1) { const a = line[at]!, b = line[(at + 1) % size]!, x = a + (b - a) * part, g = ring * (i > off ? 0.985 : 1); line[at] = (0.5 * x + 0.5 * last) * g; last = x; at = (at + 1) % size; warm += 0.32 * (x - warm); if (i > off && i % 4000 === 0 && Math.abs(x) < 1e-5 && i > off + SR * 0.5) break; lay(start + i, (0.45 * x + 0.85 * warm) * v * 1.05 * Math.min(1, i / 40), pan, 0.3); }
}
/** A reed made of odd harmonics, breath first, a little bend into the note. */
function reed(k: number, from: number, to: number, v: number, pan: number): void {
  const f = hz(k), start = Math.floor(from * SR), hold = Math.max(0.05, to - from), n = Math.floor((hold + 0.16) * SR), top = Math.min(11, Math.floor(8000 / f)); let phase = 0, air = 0;
  for (let i = 0; i < n; i += 1) { const t = i / SR, e = Math.min(1, t / 0.016) * (t > hold ? Math.max(0, 1 - (t - hold) / 0.16) ** 2 : 1) * (0.72 + 0.28 * Math.exp(-t * 7)); phase += f * (1 - 0.012 * Math.exp(-t * 55) + 0.0022 * Math.sin(33 * t) * Math.min(1, t * 1.6)) / SR; let y = 0; for (let h = 1; h <= top; h += 1) y += Math.sin(2 * Math.PI * h * phase) * (h % 2 ? 1 : 0.13) / h ** (1.75 - 0.5 * v); air += 0.35 * ((rand() * 2 - 1) - air); lay(start + i, (y * 0.42 + air * (0.05 + 0.5 * Math.exp(-t * 90))) * e * v * 0.5, pan, 0.42); }
}
/** A wet finger on a glass. */
function glass(k: number, from: number, to: number, v: number): void { const f = hz(k), start = Math.floor(from * SR), hold = to - from, n = Math.floor((hold + 1.8) * SR); for (let i = 0; i < n; i += 1) { const t = i / SR, e = Math.min(1, t / 0.9) ** 1.6 * (t > hold ? Math.exp(-(t - hold) * 3) * Math.max(0, 1 - (t - hold) / 1.8) : 1), rub = 1 + 0.16 * Math.sin(2 * Math.PI * 4.1 * t + k); for (const side of [-0.55, 0.55]) lay(start + i, (Math.sin(2 * Math.PI * f * (1 + side * 0.0009) * t) + 0.11 * Math.sin(2 * Math.PI * f * 2.32 * t) * e) * e * rub * v * 0.11, side, 0.85); } }
function strike(k: number, from: number, v: number): void {
  const start = Math.floor((from + (rand() - 0.5) * 0.007) * SR), soft = k === LOW, slap = k === SLAP; let phase = 0, hiss = 0, before = 0;
  const modes = soft ? [[74, 1, 9], [117, 0.32, 14], [171, 0.12, 20]] : slap ? [[190, 0.5, 26], [312, 0.4, 34], [540, 0.2, 48]] : k === WOOD ? [[760, 0.8, 58], [1890, 0.35, 90], [3120, 0.12, 130]] : [[2300, 0.4, 110], [4150, 0.3, 150], [6400, 0.14, 200]];
  for (let i = 0; i < SR * (soft ? 0.7 : 0.25); i += 1) { const t = i / SR; phase += 1 / SR; let y = 0; for (const [f, g, d] of modes as number[][]) y += Math.sin(2 * Math.PI * f! * phase * (soft ? 1 + 0.18 * Math.exp(-t * 40) / (1 + t * 20) : 1)) * g! * Math.exp(-t * d!); const w = rand() * 2 - 1; hiss += 0.5 * (w - hiss); before = hiss; y += before * Math.exp(-t * (soft ? 160 : 210)) * (soft ? 0.5 : 0.35); lay(start + i, y * v * v * (soft ? 1.0 : slap ? 0.6 : 0.42), soft ? 0 : k === WOOD ? -0.35 : 0.42, soft ? 0.12 : 0.34); }
}
for (const n of heard) { const v = n.vel / 127; if (n.channel === 0) string(n.key, n.from, n.to, v); else if (n.channel < 3) reed(n.key, n.from, n.to, v, n.channel === 1 ? -0.48 : 0.48); else if (n.channel === 3) glass(n.key, n.from, n.to, v); else strike(n.key, n.from, v); }
// A small wooden room, about 1.3 s.
{ const sizes = [1187, 1433, 1621, 1867, 2053, 2269, 2557, 2879], lines = sizes.map(n => new Float32Array(n)), at = new Int32Array(8), low = new Float64Array(8), gain = sizes.map(n => 10 ** (-3 * n / SR / 1.35)), out = new Float64Array(8);
  for (let i = 0; i < N; i += 1) { const l = i > 620 ? wet[0]![i - 620]! : 0, r = i > 760 ? wet[1]![i - 760]! : 0; for (let k = 0; k < 8; k += 1) { low[k]! += 0.5 * (lines[k]![at[k]!]! - low[k]!); out[k] = low[k]! * gain[k]!; } for (let h = 1; h < 8; h *= 2) for (let k = 0; k < 8; k += 1) if (!(k & h)) { const a = out[k]!, b = out[k | h]!; out[k] = (a + b) * Math.SQRT1_2; out[k | h] = (a - b) * Math.SQRT1_2; } for (let k = 0; k < 8; k += 1) { lines[k]![at[k]!] = out[k]! + (k % 2 ? r : l) * 0.4; at[k] = (at[k]! + 1) % sizes[k]!; } dry[0]![i]! += (low[0]! + low[2]! - low[4]! + low[6]!) * 0.5; dry[1]![i]! += (low[1]! - low[3]! + low[5]! + low[7]!) * 0.5; } }
let top = 0; for (const c of dry) { let x = 0, y = 0; for (let i = 0; i < N; i += 1) { const v = c[i]!; y = v - x + 0.996 * y; x = v; c[i] = y; top = Math.max(top, Math.abs(y)); } }
const bytes = Buffer.alloc(44 + N * 4); bytes.write("RIFF", 0); bytes.writeUInt32LE(36 + N * 4, 4); bytes.write("WAVEfmt ", 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22); bytes.writeUInt32LE(SR, 24); bytes.writeUInt32LE(SR * 4, 28); bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34); bytes.write("data", 36); bytes.writeUInt32LE(N * 4, 40);
for (let i = 0; i < N; i += 1) for (let c = 0; c < 2; c += 1) bytes.writeInt16LE(Math.round(Math.tanh(dry[c]![i]! / top * 1.9) / Math.tanh(1.9) * 0.89 * Math.min(1, (N - i) / (SR * 1.2)) * 32767), 44 + (i * 2 + c) * 2);
writeFileSync(`${OUT}/score.wav`, bytes); console.log(`${notes.length} notes, ${heard.length} read back`);
