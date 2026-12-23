// Music for a cinematic, made on the spot from sine waves: slow strings, a low pulse and glass
// bells in D major, in a large hall. Any length; `loop` makes the end run into the beginning.
export const SCORE_RATE = 48_000;
const TAU = 2 * Math.PI;

/** Bass note and chord (MIDI numbers), a few seconds each. */
const CHORDS: readonly (readonly [number, readonly number[]])[] = [
  [38, [57, 62, 66, 69]], [35, [54, 59, 62, 66]], [31, [55, 59, 62, 69]], [33, [57, 61, 64, 71]],
  [38, [57, 62, 66, 73]], [31, [59, 62, 66, 71]], [35, [59, 62, 66, 69]], [33, [57, 62, 64, 69]],
];
const SCALE = [74, 76, 78, 81, 83, 86, 88, 90, 93];
/** Seconds a chord lasts, about; stretched so that a whole number of them fills the piece. */
const CHORD_S = 6;
const TABLE = 2048;
/** Samples between looks at slow things such as loudness and vibrato. */
const BLOCK = 64;

/** One turn of a string's vibration, with the first point repeated at the end; `tone` is how fast its overtones fall away. */
function waveform(partials: number, tone: number): Float32Array {
  const out = new Float32Array(TABLE + 1);
  for (let k = 1; k <= partials; k += 1) {
    const share = k === 1 ? 1 : 1.2 * tone ** (k - 1) / Math.sqrt(k);
    for (let i = 0; i <= TABLE; i += 1) out[i]! += Math.sin(TAU * k * i / TABLE) * share;
  }
  return out;
}

/** Left and right samples, −1 to 1, at SCORE_RATE. */
export function composeScore(lengthS: number, loop: boolean): [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] {
  const rate = SCORE_RATE, total = Math.max(1, Math.round(lengthS * rate));
  const dry = [new Float32Array(total), new Float32Array(total)] as const, wet = [new Float32Array(total), new Float32Array(total)] as const;
  let seed = 7;
  const random = (): number => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const hz = (midi: number): number => 440 * 2 ** ((midi - 69) / 12);
  const ease = (x: number): number => { const t = Math.min(1, Math.max(0, x)); return t * t * (3 - 2 * t); };
  /** Adds a sound at sample `index`; past the end it comes round again in a loop, and is dropped otherwise. */
  const lay = (index: number, value: number, left: number, right: number, hall: number): void => {
    let at = index;
    if (at >= total || at < 0) { if (!loop) return; at = ((at % total) + total) % total; }
    dry[0][at]! += value * left * (1 - hall * 0.5);
    dry[1][at]! += value * right * (1 - hall * 0.5);
    wet[0][at]! += value * left * hall;
    wet[1][at]! += value * right * hall;
  };
  const sides = (pan: number): [number, number] => [Math.cos((pan + 1) * Math.PI / 4), Math.sin((pan + 1) * Math.PI / 4)];

  /** Bowed strings: three players a little out of tune, brighter as they play louder. */
  const strings = (midi: number, from: number, rise: number, hold: number, fall: number, gain: number, bright: number, pan: number): void => {
    const pitch = hz(midi), partials = Math.min(8, Math.floor(7000 / pitch)), length = Math.floor((rise + hold + fall) * rate), start = Math.floor(from * rate);
    // One turn of the string, played softly and played loudly; the sound moves between them.
    const soft = waveform(partials, bright * 0.35), loud = waveform(partials, bright);
    for (let player = 0; player < 3; player += 1) {
      const tune = pitch * 2 ** ((random() - 0.5) * 14 / 1200), [left, right] = sides(Math.max(-1, Math.min(1, pan + (player - 1) * 0.5))), sway = 4.6 + random(), offset = random() * TAU;
      let phase = random(), level = 0;
      for (let block = 0; block < length; block += BLOCK) {
        const t = block / rate, next = t + BLOCK / rate;
        const target = ease(next / rise) * (1 - ease((next - rise - hold) / fall)), climb = (target - level) / BLOCK;
        const step = tune * (1 + 0.0026 * Math.sin(TAU * sway * t + offset) * Math.min(1, t / 2)) / rate * TABLE;
        for (let i = block; i < Math.min(length, block + BLOCK); i += 1) {
          level += climb;
          phase = (phase + step) % TABLE;
          const at = Math.floor(phase), part = phase - at;
          const quiet = soft[at]! + (soft[at + 1]! - soft[at]!) * part, strong = loud[at]! + (loud[at + 1]! - loud[at]!) * part;
          lay(start + i, (quiet + (strong - quiet) * level) * level * level * gain / 3, left, right, 0.6);
        }
      }
    }
  };
  /** A struck glass bell, by its partials: each a spinning, shrinking arrow. */
  const bell = (midi: number, at: number, gain: number, pan: number): void => {
    const pitch = hz(midi), start = Math.floor(at * rate), length = 4.5, count = Math.floor(length * rate), [left, right] = sides(pan), sound = new Float32Array(count);
    for (const [ratio, share, ring] of [[1, 1, 1], [2, 0.35, 0.7], [2.76, 0.28, 0.45]] as const) {
      const turn = TAU * pitch * ratio / rate, shrink = Math.exp(-1.3 / ring / rate), c = Math.cos(turn) * shrink, d = Math.sin(turn) * shrink;
      let x: number = share, y = 0;
      for (let i = 0; i < count; i += 1) { sound[i]! += y; const next = x * c - y * d; y = x * d + y * c; x = next; }
    }
    for (let i = 0; i < count; i += 1) lay(start + i, sound[i]! * Math.min(1, i / (0.003 * rate)) * Math.min(1, (count - i) / (0.6 * rate)) * gain, left, right, 0.75);
  };
  const low = (midi: number, from: number, length: number, gain: number): void => {
    const pitch = hz(midi), start = Math.floor(from * rate);
    for (let i = 0; i < length * rate; i += 1) { const t = i / rate, x = TAU * pitch * t; lay(start + i, (Math.sin(x) + 0.22 * Math.sin(2 * x)) * ease(t / 1.2) * (1 - ease((t - length + 1.6) / 1.6)) * gain, 0.7, 0.7, 0.1); }
  };
  const drum = (at: number, gain: number): void => {
    const start = Math.floor(at * rate);
    let phase = 0;
    for (let i = 0; i < 2 * rate; i += 1) { const t = i / rate; phase += (38 + 46 * Math.exp(-t * 22)) / rate; lay(start + i, Math.sin(TAU * phase) * Math.exp(-t * 2.8) * Math.min(1, t / 0.004) * gain, 0.7, 0.7, 0.35); }
  };

  const count = Math.max(1, Math.round(lengthS / CHORD_S)), span = lengthS / count;
  for (let index = 0; index < count; index += 1) {
    const at = index * span, [bass, chord] = CHORDS[index % CHORDS.length]!;
    // Quiet at both ends, fullest two thirds of the way through.
    const place = (index + 0.5) / count, full = place < 2 / 3 ? ease(place * 1.5) : ease((1 - place) * 3);
    const last = !loop && index === count - 1;
    low(bass > 34 ? bass - 12 : bass, at, span + 1, 0.10 + 0.05 * full);
    chord.forEach((midi, voice) => strings(midi, at - (index === 0 && !loop ? 0 : 0.5), Math.min(2, span * 0.4), span * 0.5, Math.min(3, span * 0.6), 0.05 + 0.03 * full, 0.36 + 0.22 * full, (voice / 3 - 0.5) * 1.2));
    const notes = Math.round((1.5 + 4 * full) * span / CHORD_S);
    for (let note = 0; note < notes && !last; note += 1) bell(SCALE[Math.floor(random() * SCALE.length)]!, at + (note + 0.2 + 0.6 * random()) * span / notes, 0.032 * (0.6 + 0.6 * random()), random() * 1.6 - 0.8);
    if (full > 0.45) for (let beat = 0; beat < 4; beat += 1) drum(at + beat * span / 4, (beat === 0 ? 0.24 : 0.10) * full);
  }

  hall(dry, wet, total, loop);
  // Remove the unheard bottom, set the level, round off the rare peak.
  let top = 0;
  for (const channel of dry) {
    let x = 0, y = 0;
    // Round a loop's seam the filter carries on from the end, not from silence.
    if (loop) for (const v of channel.subarray(Math.max(0, total - 8192))) { y = v - x + 0.9975 * y; x = v; }
    for (let i = 0; i < total; i += 1) { const v = channel[i]!; y = v - x + 0.9975 * y; x = v; channel[i] = y; top = Math.max(top, Math.abs(y)); }
  }
  const drive = 1.2 / Math.max(top, 1e-6), fadeIn = Math.min(1.5, lengthS / 4), fadeOut = Math.min(4, lengthS / 3);
  for (const channel of dry) for (let i = 0; i < total; i += 1) {
    const t = i / rate, level = loop ? 1 : ease(t / fadeIn) * ease((lengthS - t) / fadeOut);
    channel[i] = Math.tanh(channel[i]! * drive) * 0.8 * level;
  }
  return [dry[0], dry[1]];
}

/** Eight delay lines fed back through a Hadamard mix, damped at the top: about five seconds of echo. */
function hall(dry: readonly Float32Array[], wet: readonly Float32Array[], total: number, loop: boolean): void {
  const sizes = [2577, 3099, 3670, 4282, 4940, 5540, 6289, 6961], lines = sizes.map(size => new Float32Array(size));
  const damped = new Float64Array(8), at = new Int32Array(8), out = new Float64Array(8), gain = sizes.map(size => 10 ** (-3 * size / SCORE_RATE / 5.2));
  // In a loop the hall is already ringing when the piece begins: run its last seconds first.
  for (let i = loop ? -Math.min(total, 5 * SCORE_RATE) : 0; i < total; i += 1) {
    const from = i < 0 ? total + i : i, l = wet[0]![from]!, r = wet[1]![from]!;
    for (let k = 0; k < 8; k += 1) { damped[k]! += 0.42 * (lines[k]![at[k]!]! - damped[k]!); out[k] = damped[k]! * gain[k]!; }
    for (let h = 1; h < 8; h *= 2) for (let k = 0; k < 8; k += 1) if (!(k & h)) { const a = out[k]!, b = out[k | h]!; out[k] = (a + b) * Math.SQRT1_2; out[k | h] = (a - b) * Math.SQRT1_2; }
    for (let k = 0; k < 8; k += 1) { lines[k]![at[k]!] = out[k]! + (k % 2 ? r : l) * 0.36; at[k] = (at[k]! + 1) % sizes[k]!; }
    if (i < 0) continue;
    dry[0]![i]! += (damped[0]! + damped[2]! - damped[4]! + damped[6]!) * 0.62;
    dry[1]![i]! += (damped[1]! - damped[3]! + damped[5]! + damped[7]!) * 0.62;
  }
}
