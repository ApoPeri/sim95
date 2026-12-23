// The music option: composes in a worker, then plays round and round until switched off.
import { SCORE_RATE } from "./score.ts";

const LOOP_S = 96, FADE_S = 1.5;

export function requestScore(lengthS: number, loop: boolean, signal?: AbortSignal): Promise<readonly Float32Array<ArrayBuffer>[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./score-worker.ts", import.meta.url), { type: "module" });
    const end = (): void => { worker.terminate(); signal?.removeEventListener("abort", abort); };
    const abort = (): void => { end(); reject(new DOMException("Stopped", "AbortError")); };
    signal?.addEventListener("abort", abort, { once: true });
    worker.onmessage = (event: MessageEvent<readonly Float32Array<ArrayBuffer>[]>) => { end(); resolve(event.data); };
    worker.onerror = event => { end(); reject(new Error(event.message || "The music could not be made")); };
    worker.postMessage({ lengthS, loop });
  });
}

export class MusicPlayer {
  private audio: AudioContext | null = null;
  private level: GainNode | null = null;
  private loading: Promise<void> | null = null;
  private wanted = false;

  async set(on: boolean): Promise<void> {
    this.wanted = on;
    if (on && !this.loading) this.loading = this.load().catch((error: unknown) => { this.loading = null; throw error; });
    await this.loading;
    if (!this.audio || !this.level) return;
    if (this.wanted) await this.audio.resume();
    const { gain } = this.level, now = this.audio.currentTime;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(gain.value, now);
    gain.linearRampToValueAtTime(this.wanted ? 1 : 0, now + FADE_S);
    // Silent is not free: once faded, stop the sound card's clock.
    if (!this.wanted) setTimeout(() => { if (!this.wanted) void this.audio?.suspend(); }, (FADE_S + 0.1) * 1000);
  }

  private async load(): Promise<void> {
    const audio = this.audio = new AudioContext(), channels = await requestScore(LOOP_S, true);
    const buffer = audio.createBuffer(2, channels[0]!.length, SCORE_RATE), source = audio.createBufferSource();
    channels.forEach((channel, index) => buffer.copyToChannel(channel, index));
    this.level = audio.createGain();
    this.level.gain.value = 0;
    source.buffer = buffer;
    source.loop = true;
    source.connect(this.level).connect(audio.destination);
    source.start();
  }

  dispose(): void { this.wanted = false; void this.audio?.close(); this.audio = null; }
}
