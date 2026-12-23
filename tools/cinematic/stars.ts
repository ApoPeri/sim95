// The engine's star field (src/app/viewer/star-field.ts), far deeper and in HDR for the film.
import { starField as stars } from "../../src/app/viewer/star-field.ts";
export interface Stars { positions: Float32Array; colours: Float32Array; sizes: Float32Array; count: number }
export function starField(faint = 60000): Stars {
  const all = stars(faint, 3.6, 9.2), count = all.length, positions = new Float32Array(count * 3), colours = new Float32Array(count * 3), sizes = new Float32Array(count);
  all.forEach(({ direction, magnitude, colour }, i) => {
    const flux = 10 ** (-0.4 * (magnitude - 2)), size = Math.min(9, 2.6 + 2.0 * flux ** 0.42), gain = flux ** 0.8 / (size / 2.6) ** 1.2;
    positions.set(direction, i * 3); sizes[i] = size; colours.set(colour.map(c => c * gain), i * 3);
  });
  return { positions, colours, sizes, count };
}
