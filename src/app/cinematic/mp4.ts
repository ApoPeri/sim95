// Puts encoded video and sound into an MP4 file: the few boxes a player needs, and no more.
// Samples go into the file in the order they arrive; the index is written at the end.

export interface Mp4Sample {
  readonly data: Uint8Array;
  /** Display time and length, in the track's own ticks. */
  readonly timestamp: number;
  readonly duration: number;
  readonly key: boolean;
}
export type Mp4Track =
  | { readonly kind: "video"; readonly codec: "avc1" | "vp09"; readonly width: number; readonly height: number; readonly timescale: number; readonly description: Uint8Array }
  | { readonly kind: "audio"; readonly codec: "mp4a" | "Opus"; readonly channels: number; readonly timescale: number; readonly description: Uint8Array };

const text = (value: string): number[] => [...value].map(character => character.charCodeAt(0));
const u8 = (...values: number[]): number[] => values;
const u16 = (...values: number[]): number[] => values.flatMap(value => [value >>> 8 & 255, value & 255]);
const u32 = (...values: number[]): number[] => values.flatMap(value => { const v = value >>> 0; return [v >>> 24, v >>> 16 & 255, v >>> 8 & 255, v & 255]; });
const u64 = (value: number): number[] => u32(Math.floor(value / 2 ** 32), value % 2 ** 32);

type Part = readonly number[] | Uint8Array;
function join(parts: readonly Part[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}
const box = (type: string, ...parts: Part[]): Uint8Array => { const body = join(parts); return join([u32(body.length + 8), text(type), body]); };
const full = (type: string, version: number, flags: number, ...parts: Part[]): Uint8Array => box(type, u32(version * 2 ** 24 + flags), ...parts);
const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

/** Runs of equal values as [count, value] pairs. */
function runs(values: readonly number[]): number[] {
  const out: number[] = [];
  for (const value of values) if (out.length > 0 && out[out.length - 1] === value) out[out.length - 2]! += 1; else out.push(1, value);
  return out;
}

/** A descriptor of the MPEG-4 elementary stream box, with its one-byte length. */
const descriptor = (tag: number, ...parts: Part[]): Uint8Array => { const body = join(parts); return join([[tag, body.length], body]); };

function sampleEntry(track: Mp4Track): Uint8Array {
  if (track.kind === "video") {
    const colour = box("colr", text("nclx"), u16(1, 1, 1), u8(0));
    return box(track.codec, u8(0, 0, 0, 0, 0, 0), u16(1), u32(0, 0, 0, 0), u16(track.width, track.height), u32(0x480000, 0x480000, 0), u16(1), new Uint8Array(32), u16(24, 0xffff),
      track.codec === "avc1" ? box("avcC", track.description) : full("vpcC", 1, 0, track.description), colour);
  }
  const sound = join([u8(0, 0, 0, 0, 0, 0), u16(1), u32(0, 0), u16(track.channels, 16, 0, 0), u32(track.timescale * 65536)]);
  if (track.codec === "Opus") return box("Opus", sound, box("dOps", track.description));
  const decoder = descriptor(4, u8(0x40, 0x15, 0, 0, 0), u32(0, 0), descriptor(5, track.description));
  return box("mp4a", sound, full("esds", 0, 0, descriptor(3, u16(0), u8(0), decoder, descriptor(6, u8(2)))));
}

interface Written { readonly size: number; readonly offset: number; readonly timestamp: number; readonly duration: number; readonly key: boolean }

export class Mp4Writer {
  private readonly tracks: readonly Mp4Track[];
  private readonly samples: Written[][];
  private readonly pieces: Blob[] = [];
  private readonly start = box("ftyp", text("isom"), u32(0x200), text("isomiso2mp41"));
  private bytes = 0;
  constructor(tracks: readonly Mp4Track[]) { this.tracks = tracks; this.samples = tracks.map(() => []); }

  add(track: number, sample: Mp4Sample): void {
    this.samples[track]!.push({ size: sample.data.length, offset: this.bytes, timestamp: sample.timestamp, duration: sample.duration, key: sample.key });
    this.bytes += sample.data.length;
    // As a blob the data can leave memory: a long 4K recording is gigabytes.
    this.pieces.push(new Blob([sample.data as Uint8Array<ArrayBuffer>]));
  }

  finish(): Blob {
    const first = this.start.length + 16; // the sample data follows its box's 64-bit header
    const seconds = Math.max(0, ...this.tracks.map((track, index) => this.length(index) / track.timescale));
    const index = box("moov", full("mvhd", 0, 0, u32(0, 0, 1000, Math.round(seconds * 1000), 0x10000), u16(0x100), new Uint8Array(10), MATRIX, new Uint8Array(24), u32(this.tracks.length + 1)),
      ...this.tracks.map((track, number) => this.trackBox(track, number, first)));
    return new Blob([this.start as Uint8Array<ArrayBuffer>, join([u32(1), text("mdat"), u64(this.bytes + 16)]) as Uint8Array<ArrayBuffer>, ...this.pieces, index as Uint8Array<ArrayBuffer>], { type: "video/mp4" });
  }

  private length(track: number): number { return this.samples[track]!.reduce((sum, sample) => sum + sample.duration, 0); }

  private trackBox(track: Mp4Track, number: number, first: number): Uint8Array {
    const samples = this.samples[number]!, length = this.length(number), video = track.kind === "video";
    // Samples arrive in decoding order; where that is not display order, say by how much each is shifted.
    let decoded = 0;
    const shifts = samples.map(sample => { const shift = sample.timestamp - decoded; decoded += sample.duration; return Math.round(shift); });
    const times = runs(samples.map(sample => Math.round(sample.duration))), shifted = runs(shifts);
    const keys = samples.flatMap((sample, index) => sample.key ? [index + 1] : []);
    const table = box("stbl",
      full("stsd", 0, 0, u32(1), sampleEntry(track)),
      full("stts", 0, 0, u32(times.length / 2), list(times)),
      ...(shifts.some(shift => shift !== 0) ? [full("ctts", 1, 0, u32(shifted.length / 2), list(shifted))] : []),
      ...(keys.length < samples.length ? [full("stss", 0, 0, u32(keys.length), list(keys))] : []),
      full("stsc", 0, 0, u32(1, 1, 1, 1)),
      full("stsz", 0, 0, u32(0, samples.length), list(samples.map(sample => sample.size))),
      full("co64", 0, 0, u32(samples.length), join(samples.map(sample => u64(first + sample.offset)))));
    return box("trak",
      full("tkhd", 0, 3, u32(0, 0, number + 1, 0, Math.round(length / track.timescale * 1000), 0, 0), u16(0, 0, video ? 0 : 0x100, 0), MATRIX, u32(video ? track.width * 65536 : 0, video ? track.height * 65536 : 0)),
      box("mdia",
        full("mdhd", 0, 0, u32(0, 0, track.timescale, Math.round(length)), u16(0x55c4, 0)),
        full("hdlr", 0, 0, u32(0), text(video ? "vide" : "soun"), u32(0, 0, 0), u8(0)),
        box("minf", video ? full("vmhd", 0, 1, u16(0, 0, 0, 0)) : full("smhd", 0, 0, u16(0, 0)),
          box("dinf", full("dref", 0, 0, u32(1), full("url ", 0, 1))), table)));
  }
}

/** Many 32-bit numbers at once, without spreading them all as arguments. */
function list(values: readonly number[]): Uint8Array {
  const out = new Uint8Array(values.length * 4), view = new DataView(out.buffer);
  values.forEach((value, index) => view.setUint32(index * 4, value));
  return out;
}
