import assert from "node:assert/strict";
import { test } from "node:test";
import { Mp4Writer } from "../../src/app/cinematic/mp4.ts";

interface Box { readonly type: string; readonly start: number; readonly end: number }
function boxes(view: DataView, start: number, end: number): Box[] {
  const found: Box[] = [];
  for (let at = start; at < end;) {
    let size = view.getUint32(at), header = 8;
    const type = String.fromCharCode(...[4, 5, 6, 7].map(offset => view.getUint8(at + offset)));
    if (size === 1) { size = Number(view.getBigUint64(at + 8)); header = 16; }
    assert.ok(size >= header && at + size <= end, `${type} fits in what holds it`);
    found.push({ type, start: at + header, end: at + size });
    at += size;
  }
  return found;
}

test("an MP4 file's index points at every sample, in order and at the right times", async () => {
  const writer = new Mp4Writer([
    { kind: "video", codec: "avc1", width: 64, height: 36, timescale: 90_000, description: new Uint8Array([1, 2, 3]) },
    { kind: "audio", codec: "mp4a", channels: 2, timescale: 48_000, description: new Uint8Array([0x11, 0x90]) },
  ]);
  // Shown in the order 0, 2, 1 — as an encoder that looks ahead sends them.
  const shown = [0, 6000, 3000], data = [[10, 11, 12], [20], [30, 31]];
  shown.forEach((timestamp, index) => {
    writer.add(0, { data: new Uint8Array(data[index]!), timestamp, duration: 3000, key: index === 0 });
    writer.add(1, { data: new Uint8Array([100 + index]), timestamp: index * 1024, duration: 1024, key: true });
  });
  const view = new DataView(await writer.finish().arrayBuffer()), top = boxes(view, 0, view.byteLength);
  assert.deepEqual(top.map(box => box.type), ["ftyp", "mdat", "moov"]);
  const inside = (box: Box, ...path: string[]): Box => path.reduce((parent, type) => boxes(view, parent.start, parent.end).find(child => child.type === type)!, box);
  const tracks = boxes(view, top[2]!.start, top[2]!.end).filter(box => box.type === "trak");
  assert.equal(tracks.length, 2);
  const table = (track: Box, type: string): Box => inside(track, "mdia", "minf", "stbl", type);
  const sizes = table(tracks[0]!, "stsz"), offsets = table(tracks[0]!, "co64");
  data.forEach((sample, index) => {
    assert.equal(view.getUint32(sizes.start + 12 + index * 4), sample.length);
    const at = Number(view.getBigUint64(offsets.start + 8 + index * 8));
    assert.deepEqual(sample.map((_, offset) => view.getUint8(at + offset)), sample);
  });
  const shifts = table(tracks[0]!, "ctts");
  assert.deepEqual([0, 1, 2].map(index => view.getInt32(shifts.start + 12 + index * 8)), [0, 3000, -3000]);
  const keys = table(tracks[0]!, "stss");
  assert.deepEqual([view.getUint32(keys.start + 4), view.getUint32(keys.start + 8)], [1, 1]);
  assert.equal(boxes(view, inside(tracks[1]!, "mdia", "minf", "stbl").start, inside(tracks[1]!, "mdia", "minf", "stbl").end).some(box => box.type === "stss"), false);
});
