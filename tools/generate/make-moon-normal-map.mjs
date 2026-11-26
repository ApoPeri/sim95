// Builds web/public/textures/moon-normal.png (then convert to JPEG with sips, see CREDITS.md)
// from NASA SVS CGI Moon Kit LOLA elevation, ldem_16_uint.tif (5760 x 2880, uncompressed
// 16-bit, half-metres above 1727.4 km): https://svs.gsfc.nasa.gov/4720
//   node tools/generate/make-moon-normal-map.mjs path/to/ldem_16_uint.tif [width=4096]
// Output: equirectangular, north up, longitude −180°…180° left to right (the near side at the
// centre, like the LROC colour map). Tangent-space normal: R = east, G = north, B = up, each
// mapped from [−1, 1] to [0, 255].
import { readFileSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const [input, widthArg] = process.argv.slice(2);
if (!input) throw new Error("usage: node tools/generate/make-moon-normal-map.mjs ldem_16_uint.tif [width]");
const data = readFileSync(input);
if (data.toString("latin1", 0, 2) !== "II") throw new Error("expected a little-endian TIFF");
const ifd = data.readUInt32LE(4);
const tags = new Map();
for (let i = 0, n = data.readUInt16LE(ifd); i < n; i += 1) {
  const entry = ifd + 2 + 12 * i;
  const type = data.readUInt16LE(entry + 2);
  tags.set(data.readUInt16LE(entry), { type, count: data.readUInt32LE(entry + 4), value: type === 3 ? data.readUInt16LE(entry + 8) : data.readUInt32LE(entry + 8) });
}
const srcW = tags.get(256).value, srcH = tags.get(257).value;
if (tags.get(258).value !== 16 || tags.get(259).value !== 1) throw new Error("expected uncompressed 16-bit samples");
// Strip offsets (one strip per row, or any layout): read each strip into a row-major array.
const offsets = tags.get(273), counts = tags.get(279);
const height = new Float32Array(srcW * srcH);
let cursor = 0;
for (let s = 0; s < offsets.count; s += 1) {
  const offset = offsets.count === 1 ? offsets.value : data.readUInt32LE(offsets.value + 4 * s);
  const bytes = counts.count === 1 ? counts.value : data.readUInt32LE(counts.value + 4 * s);
  for (let b = 0; b < bytes; b += 2) height[cursor++] = data.readUInt16LE(offset + b) * 0.5; // metres
}
if (cursor !== srcW * srcH) throw new Error(`read ${cursor} samples, expected ${srcW * srcH}`);

const MOON_RADIUS_M = 1737400;
const outW = Number(widthArg ?? 4096), outH = outW / 2;
/** Bilinear height in metres at fractional source pixel (x wraps in longitude, y clamps). */
const sample = (x, y) => {
  y = Math.min(srcH - 1, Math.max(0, y));
  const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  const at = (i, j) => height[Math.min(srcH - 1, j) * srcW + (((i % srcW) + srcW) % srcW)];
  return (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
};
const rows = Buffer.alloc((outW * 3 + 1) * outH);
const stepRad = Math.PI / outH; // one output pixel, in latitude and in longitude
for (let j = 0; j < outH; j += 1) {
  const latitude = Math.PI / 2 - (j + 0.5) * stepRad;
  const eastM = Math.max(MOON_RADIUS_M * Math.cos(latitude) * stepRad, 1);
  const northM = MOON_RADIUS_M * stepRad;
  rows[j * (outW * 3 + 1)] = 0; // PNG filter: none
  for (let i = 0; i < outW; i += 1) {
    const sx = (i + 0.5) / outW * srcW - 0.5, sy = (j + 0.5) / outH * srcH - 0.5;
    const dx = srcW / outW, dy = srcH / outH;
    const dhEast = (sample(sx + dx, sy) - sample(sx - dx, sy)) / (2 * eastM);
    const dhNorth = (sample(sx, sy - dy) - sample(sx, sy + dy)) / (2 * northM);
    const length = Math.hypot(dhEast, dhNorth, 1);
    const o = j * (outW * 3 + 1) + 1 + i * 3;
    rows[o] = Math.round((-dhEast / length * 0.5 + 0.5) * 255);
    rows[o + 1] = Math.round((-dhNorth / length * 0.5 + 0.5) * 255);
    rows[o + 2] = Math.round((1 / length * 0.5 + 0.5) * 255);
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (buffer) => { let c = 0xffffffff; for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, body) => {
  const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write(type, 4, "latin1");
  const tail = Buffer.alloc(4); tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, tail]);
};
const header = Buffer.alloc(13);
header.writeUInt32BE(outW, 0); header.writeUInt32BE(outH, 4); header[8] = 8; header[9] = 2; // 8-bit RGB
const out = new URL("../../web/public/textures/moon-normal.png", import.meta.url);
writeFileSync(out, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows, { level: 9 })), chunk("IEND", Buffer.alloc(0))]));
console.log(`${srcW}x${srcH} -> ${outW}x${outH} ${out.pathname}`);
