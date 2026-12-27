/**
 * Convolves one band of an interleaved three-band image with a symmetric-length kernel, along rows
 * then along columns, holding the edge pixels outside the image. The sums run in kernel order, so
 * the result is the same to the last bit as the plain clamped-index loops.
 */
export function convolveBand(data: Float32Array, width: number, height: number, band: number, kernel: Float32Array | Float64Array): void {
  const taps = kernel.length, radius = (taps - 1) / 2;
  // Rows: a line with its ends held on both sides needs no index checks.
  const line = new Float64Array(width + 2 * radius);
  for (let y = 0; y < height; y += 1) {
    const base = y * width * 3 + band;
    for (let x = 0; x < width; x += 1) line[radius + x] = data[base + 3 * x]!;
    line.fill(line[radius]!, 0, radius);
    line.fill(line[radius + width - 1]!, radius + width);
    for (let x = 0; x < width; x += 1) {
      let value = 0, k = 0;
      // Four at a time, still added one after the other.
      for (; k + 3 < taps; k += 4) value = value + kernel[k]! * line[x + k]! + kernel[k + 1]! * line[x + k + 1]! + kernel[k + 2]! * line[x + k + 2]! + kernel[k + 3]! * line[x + k + 3]!;
      for (; k < taps; k += 1) value += kernel[k]! * line[x + k]!;
      data[base + 3 * x] = value;
    }
  }
  // Columns, a whole row at a time so memory is read in order.
  const plane = new Float32Array(width * height), sums = new Float64Array(width);
  for (let index = 0; index < plane.length; index += 1) plane[index] = data[index * 3 + band]!;
  for (let y = 0; y < height; y += 1) {
    sums.fill(0);
    const rowOf = (k: number): number => Math.min(height - 1, Math.max(0, y + k - radius)) * width;
    let k = 0;
    for (; k + 3 < taps; k += 4) {
      const wa = kernel[k]!, wb = kernel[k + 1]!, wc = kernel[k + 2]!, wd = kernel[k + 3]!, a = rowOf(k), b = rowOf(k + 1), c = rowOf(k + 2), d = rowOf(k + 3);
      for (let x = 0; x < width; x += 1) sums[x] = sums[x]! + wa * plane[a + x]! + wb * plane[b + x]! + wc * plane[c + x]! + wd * plane[d + x]!;
    }
    for (; k < taps; k += 1) {
      const weight = kernel[k]!, row = rowOf(k);
      for (let x = 0; x < width; x += 1) sums[x]! += weight * plane[row + x]!;
    }
    const base = y * width * 3 + band;
    for (let x = 0; x < width; x += 1) data[base + 3 * x] = sums[x]!;
  }
}
