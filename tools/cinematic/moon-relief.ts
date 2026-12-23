// Recovers lunar elevation from the viewer's normal map (LOLA slopes): the least-squares surface
// whose east and north slopes match the map, solved exactly on the sphere. A Fourier transform in
// longitude splits it into one tridiagonal system in latitude per wavenumber.
//   node tools/cinematic/moon-relief.ts       writes cinematic/.cache/moon-relief.bin
// Output: width × height little-endian uint16, north row first, spanning MIN_M … MAX_M.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const W = 4096, H = 2048, R = 1737400, STEP = Math.PI / H, MIN_M = -11000, MAX_M = 11000;
const decoded = spawnSync("ffmpeg", ["-loglevel", "error", "-i", "web/public/textures/moon-normal.jpg", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: W * H * 3 + 1024 });
const rgb = decoded.stdout;
if (rgb.length !== W * H * 3) throw new Error(`decoded ${rgb.length} bytes`);

/** In-place radix-2 FFT of length W. */
const cos = Float64Array.from({ length: W / 2 }, (_, i) => Math.cos(2 * Math.PI * i / W)), sin = Float64Array.from({ length: W / 2 }, (_, i) => Math.sin(2 * Math.PI * i / W));
function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  for (let i = 1, j = 0; i < W; i += 1) { let bit = W >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { [re[i], re[j]] = [re[j]!, re[i]!]; [im[i], im[j]] = [im[j]!, im[i]!]; } }
  for (let size = 2; size <= W; size *= 2) {
    const half = size / 2, stride = W / size;
    for (let start = 0; start < W; start += size) for (let k = 0; k < half; k += 1) {
      const c = cos[k * stride]!, s = inverse ? sin[k * stride]! : -sin[k * stride]!, a = start + k, b = a + half;
      const x = re[b]! * c - im[b]! * s, y = re[b]! * s + im[b]! * c;
      re[b] = re[a]! - x; im[b] = im[a]! - y; re[a]! += x; im[a]! += y;
    }
  }
}

// Slopes, metres per metre: normal = (−dh/dE, −dh/dN, 1)/length.
const east = Array.from({ length: H }, () => new Float64Array(W)), north = Array.from({ length: H }, () => new Float64Array(W));
for (let j = 0; j < H; j += 1) {
  let meanEast = 0;
  for (let i = 0; i < W; i += 1) {
    const o = (j * W + i) * 3, nx = rgb[o]! / 127.5 - 1, ny = rgb[o + 1]! / 127.5 - 1, nz = Math.max(0.2, rgb[o + 2]! / 127.5 - 1);
    east[j]![i] = -nx / nz; north[j]![i] = -ny / nz; meanEast -= nx / nz;
  }
  for (let i = 0; i < W; i += 1) east[j]![i]! -= meanEast / W; // a closed circle climbs nowhere
}
// Minimise ∫ |∇h − g|² cosφ: per wavenumber k, −k²/cosφ·h + d/dφ(cosφ dh/dφ) = ik·gE + d/dφ(cosφ gN), all × R.
const lat = (j: number) => Math.PI / 2 - (j + 0.5) * STEP; // row centre
const er = Array.from({ length: H }, () => new Float64Array(W)), nr = Array.from({ length: H }, () => new Float64Array(W));
for (let j = 0; j < H; j += 1) { er[j]!.set(new Float64Array(W)); fft(east[j]!, er[j]!, false); fft(north[j]!, nr[j]!, false); }
const hr = Array.from({ length: H }, () => new Float64Array(W)), hi = Array.from({ length: H }, () => new Float64Array(W));
const upper = new Float64Array(H), diagonal = new Float64Array(H), br = new Float64Array(H), bi = new Float64Array(H);
for (let k = 0; k < W; k += 1) {
  const wave = k <= W / 2 ? k : k - W, slope = Math.sin(wave * STEP) / STEP; // the map took central differences
  for (let j = 0; j < H; j += 1) {
    const c = Math.cos(lat(j)), above = j > 0 ? Math.cos(lat(j) + STEP / 2) : 0, below = j < H - 1 ? Math.cos(lat(j) - STEP / 2) : 0;
    const a = above / STEP ** 2, d = below / STEP ** 2;
    // 8-bit slopes drift over long distances, so relief wider than about 1,000 km (degree 11) is damped out.
    // The extra k² term fixes the checkerboard mode, which central differences cannot see.
    diagonal[j] = -a - d - slope * slope / c - (wave * wave - slope * slope) * 0.25 / c - 120 * c; upper[j] = d;
    const face = (n: Float64Array[], up: boolean) => up ? (j > 0 ? above * (n[j - 1]![k]! + n[j]![k]!) / 2 : 0) : (j < H - 1 ? below * (n[j]![k]! + n[j + 1]![k]!) / 2 : 0);
    br[j] = R * (-slope * er[j]![k]! + (face(north, true) - face(north, false)) / STEP);
    bi[j] = R * (slope * east[j]![k]! + (face(nr, true) - face(nr, false)) / STEP);
  }
  // Thomas algorithm; the matrix is symmetric, so row j's lower entry is row j−1's upper.
  for (let j = 1; j < H; j += 1) { const m = upper[j - 1]! / diagonal[j - 1]!; diagonal[j]! -= m * upper[j - 1]!; br[j]! -= m * br[j - 1]!; bi[j]! -= m * bi[j - 1]!; }
  let x = 0, y = 0;
  for (let j = H - 1; j >= 0; j -= 1) { x = (br[j]! - (j < H - 1 ? upper[j]! * x : 0)) / diagonal[j]!; y = (bi[j]! - (j < H - 1 ? upper[j]! * y : 0)) / diagonal[j]!; hr[j]![k] = x; hi[j]![k] = y; }
}
let low = Infinity, high = -Infinity, sum = 0, weight = 0, square = 0;
const out = new Uint16Array(W * H), rows: Float64Array[] = [];
for (let j = 0; j < H; j += 1) { fft(hr[j]!, hi[j]!, true); const c = Math.cos(lat(j)); for (let i = 0; i < W; i += 1) { hr[j]![i]! /= W; sum += hr[j]![i]! * c; weight += c; } rows.push(hr[j]!); }
for (let j = 0; j < H; j += 1) for (let i = 0; i < W; i += 1) {
  const h = rows[j]![i]! - sum / weight; low = Math.min(low, h); high = Math.max(high, h); square += h * h * Math.cos(lat(j));
  out[j * W + i] = Math.round(Math.min(1, Math.max(0, (h - MIN_M) / (MAX_M - MIN_M))) * 65535);
}
writeFileSync("cinematic/.cache/moon-relief.bin", Buffer.from(out.buffer));
const at = (la: number, lo: number) => (rows[Math.round((90 - la) / 180 * H - 0.5)]![Math.round((lo + 180) / 360 * W - 0.5)]! - sum / weight).toFixed(0);
console.log(`relief ${low.toFixed(0)} … ${high.toFixed(0)} m, rms ${Math.sqrt(square / weight).toFixed(0)} m`);
console.log(`South Pole–Aitken floor ${at(-53, -169)} m, Mare Imbrium ${at(33, -16)} m, far-side highlands ${at(5, -158)} m, Orientale ${at(-19, -95)} m, Tycho floor ${at(-43.3, -11.2)} m`);
