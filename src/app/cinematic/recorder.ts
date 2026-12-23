// Records the view to an MP4 file, frame by frame: time stands still while a frame is drawn, so
// the video is smooth and sharp however slow the machine. What is recorded is whatever the view
// is doing (a script, keyframes, or the running clock), with its labels.
import { DefaultLoadingManager } from "three";
import type { OrbitViewer } from "../viewer/viewer.ts";
import { FrameGather } from "./frame-gather.ts";
import { Mp4Writer, type Mp4Track } from "./mp4.ts";
import { SCORE_RATE } from "./score.ts";
import { requestScore } from "./music.ts";

/** Labels and lines are sized as on a screen this many pixels high, whatever the video's size. */
const SCREEN_HEIGHT = 1080;
/** The share of a frame's time the shutter is open. */
const SHUTTER = 0.5;

export interface RecordOptions {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly durationS: number;
  /** Moments averaged into each frame; 1 for no motion blur. */
  readonly blur: number;
  readonly music: boolean;
  readonly signal: AbortSignal;
  readonly progress: (message: string, share: number) => void;
}
export interface RecordHost {
  readonly viewer: OrbitViewer;
  readonly container: HTMLElement;
  /** The script's caption line, if one is showing. */
  readonly caption: HTMLElement;
  /** Moves the simulation to page time `wallMs` and draws it. */
  frame(wallMs: number): void;
  /** Still working something out that the picture should show. */
  busy(): boolean;
}

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function chooseVideo(options: RecordOptions): Promise<VideoEncoderConfig> {
  if (typeof VideoEncoder === "undefined") throw new Error("this browser cannot encode video; use a current Chrome, Edge or Safari");
  const pixels = options.width * options.height * options.fps, bitrate = Math.min(80e6, Math.max(4e6, pixels * 0.16));
  // H.264 plays everywhere. Levels 4.2, 5.1 and 5.2 cover sizes up to 4K at 60 frames a second.
  for (const codec of ["avc1.64002a", "avc1.640033", "avc1.640034", "vp09.00.51.08"]) {
    const config: VideoEncoderConfig = { codec, width: options.width, height: options.height, framerate: options.fps, bitrate, latencyMode: "quality", ...(codec.startsWith("avc1") ? { avc: { format: "avc" } } : {}) };
    if ((await VideoEncoder.isConfigSupported(config).catch(() => null))?.supported) return config;
  }
  throw new Error(`this browser cannot encode ${options.width} × ${options.height} video at ${options.fps} frames a second`);
}

interface EncodedSound { readonly track: Mp4Track; readonly chunks: readonly { readonly data: Uint8Array; readonly timestamp: number; readonly duration: number }[] }
async function encodeSound(options: RecordOptions): Promise<EncodedSound> {
  const channels = await requestScore(options.durationS, false, options.signal), chunks: EncodedSound["chunks"][number][] = [];
  if (typeof AudioEncoder === "undefined") throw new Error("this browser cannot encode sound; record without music");
  let config: AudioEncoderConfig | null = null;
  for (const codec of ["mp4a.40.2", "opus"]) {
    const candidate = { codec, sampleRate: SCORE_RATE, numberOfChannels: 2, bitrate: 192_000 };
    if ((await AudioEncoder.isConfigSupported(candidate).catch(() => null))?.supported) { config = candidate; break; }
  }
  if (!config) throw new Error("this browser cannot encode sound; record without music");
  let description: Uint8Array | null = null, failure: Error | null = null;
  const encoder = new AudioEncoder({
    output(chunk, metadata) {
      const given = metadata?.decoderConfig?.description;
      if (given && !description) description = bytes(given);
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      chunks.push({ data, timestamp: Math.round(chunk.timestamp * SCORE_RATE / 1e6), duration: Math.round((chunk.duration ?? 0) * SCORE_RATE / 1e6) });
    },
    error(error) { failure = error; },
  });
  encoder.configure(config);
  const total = channels[0]!.length, block = SCORE_RATE;
  for (let start = 0; start < total; start += block) {
    const frames = Math.min(block, total - start), data = new Float32Array(frames * 2);
    channels.forEach((channel, index) => data.set(channel.subarray(start, start + frames), index * frames));
    const audio = new AudioData({ format: "f32-planar", sampleRate: SCORE_RATE, numberOfChannels: 2, numberOfFrames: frames, timestamp: Math.round(start / SCORE_RATE * 1e6), data });
    encoder.encode(audio);
    audio.close();
  }
  await encoder.flush();
  encoder.close();
  if (failure) throw failure;
  const opus = config.codec === "opus";
  // Without a description from the browser: 48 kHz stereo, said the way each format says it.
  const known = description ? (opus ? opusBox(description) : description) : opus ? new Uint8Array([0, 2, 1, 56, 0, 0, 0xbb, 0x80, 0, 0, 0]) : new Uint8Array([0x11, 0x90]);
  return { track: { kind: "audio", codec: opus ? "Opus" : "mp4a", channels: 2, timescale: SCORE_RATE, description: known }, chunks };
}
/** The Ogg "OpusHead" header (little-endian) as MP4's dOps contents (big-endian). */
function opusBox(head: Uint8Array): Uint8Array {
  if (head.length < 19) return head;
  const from = new DataView(head.buffer, head.byteOffset), out = new Uint8Array(11), to = new DataView(out.buffer);
  out[1] = head[9]!;
  to.setUint16(2, from.getUint16(10, true));
  to.setUint32(4, from.getUint32(12, true));
  to.setInt16(8, from.getInt16(16, true));
  return out;
}
const bytes = (source: AllowSharedBufferSource): Uint8Array => ArrayBuffer.isView(source) ? new Uint8Array(source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength) as ArrayBuffer) : new Uint8Array((source as ArrayBuffer).slice(0));

/** Draws the page's labels over the picture, where they stand over the view. */
function drawLabels(pen: CanvasRenderingContext2D, host: RecordHost, scale: number, width: number, height: number): void {
  const base = host.container.getBoundingClientRect();
  pen.save();
  pen.scale(scale, scale);
  pen.textBaseline = "middle";
  for (const element of host.container.querySelectorAll<HTMLElement>("*")) {
    if (element.tagName === "CANVAS") continue;
    const own = [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join("").trim();
    if (own === "" || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const style = getComputedStyle(element), box = element.getBoundingClientRect();
    const x = box.left - base.left, y = box.top - base.top;
    if (x > width / scale || y > height / scale || x + box.width < 0 || y + box.height < 0) continue;
    pen.globalAlpha = Number(style.opacity);
    if (style.backgroundColor !== "rgba(0, 0, 0, 0)") { pen.fillStyle = style.backgroundColor; pen.fillRect(x, y, box.width, box.height); }
    const border = parseFloat(style.borderTopWidth);
    if (border > 0 && style.borderTopStyle !== "none") { pen.strokeStyle = style.borderTopColor; pen.lineWidth = border; pen.strokeRect(x + border / 2, y + border / 2, box.width - border, box.height - border); }
    pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    if (style.textShadow !== "none") { pen.shadowColor = "#000"; pen.shadowBlur = 2 * scale; pen.shadowOffsetX = pen.shadowOffsetY = scale; }
    pen.fillStyle = style.color;
    const lines = (element.innerText || own).split("\n"), inset = parseFloat(style.paddingLeft) + border;
    lines.forEach((line, index) => pen.fillText(line, x + inset, y + box.height * (index + 0.5) / lines.length));
    pen.shadowColor = "transparent";
  }
  if (!host.caption.hidden && host.caption.textContent) {
    const words = host.caption.textContent.split(/\s+/), lines: string[] = [], room = width / scale * 0.8;
    pen.globalAlpha = 1;
    pen.font = `22px ${getComputedStyle(host.caption).fontFamily}`;
    for (const word of words) { const longer = lines.length > 0 ? `${lines[lines.length - 1]} ${word}` : word; if (lines.length > 0 && pen.measureText(longer).width <= room) lines[lines.length - 1] = longer; else lines.push(word); }
    pen.textAlign = "center";
    pen.shadowColor = "#000";
    pen.shadowBlur = 6 * scale;
    pen.fillStyle = "#fff";
    lines.forEach((line, index) => pen.fillText(line, width / scale / 2, height / scale - 48 - (lines.length - 1 - index) * 30));
  }
  pen.restore();
}

export async function recordVideo(host: RecordHost, options: RecordOptions): Promise<Blob> {
  const { width, height, fps, signal } = options, { viewer } = host, ratio = height / SCREEN_HEIGHT;
  const config = await chooseVideo(options);
  const total = Math.max(1, Math.round(options.durationS * fps)), moments = Math.max(1, Math.round(options.blur));
  options.progress(options.music ? "Composing the music" : "Getting ready", 0);
  const sound = options.music ? await encodeSound(options) : null;

  const startMs = performance.now();
  let nowMs = startMs, loading = false;
  const manager = DefaultLoadingManager, { onStart, onLoad } = manager;
  manager.onStart = (...values) => { loading = true; onStart?.(...values); };
  manager.onLoad = () => { loading = false; onLoad?.(); };
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const pen = canvas.getContext("2d", { alpha: false })!;
  let gather: FrameGather | null = null, encoder: VideoEncoder | null = null;
  try {
    if (moments > 1) gather = new FrameGather(width, height);
    viewer.setCapture({ width: width / ratio, height: SCREEN_HEIGHT, pixelRatio: ratio, nowMs: () => nowMs });
    const draw = (): void => { signal.throwIfAborted(); host.frame(nowMs); };
    /** Draws the same moment again until everything it needs has arrived. */
    const settle = async (leastMs: number, mostMs: number): Promise<void> => {
      const from = performance.now();
      for (;;) {
        draw();
        const waited = performance.now() - from;
        if ((waited >= leastMs && !loading && !host.busy()) || waited > mostMs) return;
        await pause(30);
      }
    };
    await settle(800, 30_000);

    let writer: Mp4Writer | null = null, failure: Error | null = null, soundAt = 0;
    const addSound = (untilS: number): void => {
      while (writer && sound && soundAt < sound.chunks.length && sound.chunks[soundAt]!.timestamp / SCORE_RATE <= untilS) writer.add(1, { ...sound.chunks[soundAt++]!, key: true });
    };
    // Ticks of 1/90000 s come out whole at every usual frame rate.
    const TICKS = 90_000, frameTicks = TICKS / fps;
    encoder = new VideoEncoder({
      output(chunk, metadata) {
        if (!writer) {
          const given = metadata?.decoderConfig?.description, vp9 = config.codec.startsWith("vp09");
          if (!given && !vp9) { failure = new Error("the browser gave no description of its H.264 video"); return; }
          // VP9: profile 0, level 5.1, 8 bits, 4:2:0, BT.709.
          const description = vp9 ? new Uint8Array([0, 51, 0x82, 1, 1, 1, 0, 0]) : bytes(given!);
          writer = new Mp4Writer([{ kind: "video", codec: vp9 ? "vp09" : "avc1", width, height, timescale: TICKS, description }, ...(sound ? [sound.track] : [])]);
        }
        const data = new Uint8Array(chunk.byteLength), number = Math.round(chunk.timestamp * fps / 1e6);
        chunk.copyTo(data);
        writer.add(0, { data, timestamp: Math.round(number * frameTicks), duration: Math.round((number + 1) * frameTicks) - Math.round(number * frameTicks), key: chunk.type === "key" });
        addSound(number / fps);
      },
      error(error) { failure = error; },
    });
    encoder.configure({ ...config, colorSpace: { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false } } as VideoEncoderConfig);
    for (let index = 0; index < total; index += 1) {
      for (let moment = 0; moment < moments; moment += 1) {
        nowMs = startMs + (index + SHUTTER * moment / moments) / fps * 1000;
        draw();
        // A closer look can call for sharper maps part-way through: wait for them.
        if (moment === 0 && (loading || host.busy())) await settle(0, 10_000);
        gather?.gather(viewer.canvas, moment, moments);
      }
      pen.drawImage(gather?.canvas ?? viewer.canvas, 0, 0, width, height);
      drawLabels(pen, host, ratio, width, height);
      const frame = new VideoFrame(canvas, { timestamp: Math.round(index / fps * 1e6), duration: Math.round(1e6 / fps) });
      encoder.encode(frame, { keyFrame: index % (fps * 2) === 0 });
      frame.close();
      options.progress(`Recording frame ${index + 1} of ${total}`, (index + 1) / total);
      do await pause(0); while (encoder.encodeQueueSize > 3 && !failure && !signal.aborted);
      if (failure) throw failure;
    }
    await encoder.flush();
    if (failure) throw failure;
    if (!writer) throw new Error("the browser's encoder returned no video");
    addSound(Infinity);
    return (writer as Mp4Writer).finish();
  } finally {
    if (encoder && encoder.state !== "closed") encoder.close();
    gather?.dispose();
    viewer.setCapture(null);
    manager.onStart = onStart;
    manager.onLoad = onLoad;
  }
}
