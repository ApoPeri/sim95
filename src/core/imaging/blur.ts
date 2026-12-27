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
      let value = 0;
      for (let k = 0; k < taps; k += 1) value += kernel[k]! * line[x + k]!;
      data[base + 3 * x] = value;
    }
  }
  // Columns, a whole row at a time so memory is read in order.
  const plane = new Float32Array(width * height), sums = new Float64Array(width);
  for (let index = 0; index < plane.length; index += 1) plane[index] = data[index * 3 + band]!;
  for (let y = 0; y < height; y += 1) {
    sums.fill(0);
    for (let k = 0; k < taps; k += 1) {
      const weight = kernel[k]!, row = Math.min(height - 1, Math.max(0, y + k - radius)) * width;
      for (let x = 0; x < width; x += 1) sums[x]! += weight * plane[row + x]!;
    }
    const base = y * width * 3 + band;
    for (let x = 0; x < width; x += 1) data[base + 3 * x] = sums[x]!;
  }
}
