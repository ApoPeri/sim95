// Interface sounds, made on the spot: a rising chime at the start and a tick for every button.
let audio: AudioContext | null = null;

function output(): AudioContext {
  audio ??= new AudioContext();
  if (audio.state === "suspended") void audio.resume();
  return audio;
}

/** A soft bell: a tone and its octave, fading out. */
function note(context: AudioContext, frequencyHz: number, atS: number, lengthS: number, volume: number): void {
  for (const [ratio, share] of [[1, 1], [2.01, 0.3]] as const) {
    const tone = context.createOscillator(), gain = context.createGain();
    tone.type = "triangle";
    tone.frequency.value = frequencyHz * ratio;
    gain.gain.setValueAtTime(0, atS);
    gain.gain.linearRampToValueAtTime(volume * share, atS + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, atS + lengthS);
    tone.connect(gain).connect(context.destination);
    tone.start(atS);
    tone.stop(atS + lengthS);
  }
}

export function playStartup(): void {
  const context = output(), start = context.currentTime + 0.05;
  for (const [step, frequencyHz] of [196, 293.66, 440, 493.88, 739.99].entries()) note(context, frequencyHz, start + step * 0.17, 2.4 - step * 0.17, 0.07);
}

export function playClick(): void {
  const context = output(), length = Math.round(context.sampleRate * 0.014);
  const buffer = context.createBuffer(1, length, context.sampleRate), samples = buffer.getChannelData(0);
  for (let k = 0; k < length; k += 1) samples[k] = Math.sin(k * 2 * Math.PI * 1900 / context.sampleRate) * Math.exp(-7 * k / length);
  const source = context.createBufferSource(), gain = context.createGain();
  gain.gain.value = 0.12;
  source.buffer = buffer;
  source.connect(gain).connect(context.destination);
  source.start();
}
