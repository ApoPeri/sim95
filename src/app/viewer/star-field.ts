// The night sky as it really is: the brightest stars at their true places (J2000 right ascension
// in hours, declination in degrees, visual magnitude, B−V colour), and fainter ones scattered at
// random down to the naked eye's limit, thicker towards the plane of the Milky Way.
// Directions are in the scene's inertial axes: (x, z, −y) of ECI, as render-frame.ts.
const BRIGHT = `
6.752 -16.72 -1.46 0.00|6.399 -52.70 -0.74 0.15|14.660 -60.83 -0.27 0.71|14.261 19.18 -0.05 1.23|18.616 38.78 0.03 0.00|5.278 46.00 0.08 0.80|5.242 -8.20 0.13 -0.03|7.655 5.22 0.34 0.42
1.629 -57.24 0.46 -0.16|5.919 7.41 0.50 1.85|14.064 -60.37 0.61 -0.23|19.846 8.87 0.76 0.22|12.443 -63.10 0.76 -0.24|4.599 16.51 0.86 1.54|16.490 -26.43 0.96 1.83|13.420 -11.16 0.97 -0.23
7.755 28.03 1.14 1.00|22.961 -29.62 1.16 0.09|20.690 45.28 1.25 0.09|12.795 -59.69 1.25 -0.23|10.140 11.97 1.40 -0.11|6.977 -28.97 1.50 -0.21|7.577 31.89 1.58 0.03|12.519 -57.11 1.64 1.59
17.560 -37.10 1.62 -0.22|5.419 6.35 1.64 -0.22|5.438 28.61 1.65 -0.13|9.220 -69.72 1.68 0.00|5.604 -1.20 1.69 -0.18|22.137 -46.96 1.74 -0.13|5.679 -1.94 1.77 -0.21|12.900 55.96 1.77 -0.02
3.405 49.86 1.79 0.48|11.062 61.75 1.79 1.07|7.140 -26.39 1.84 0.68|18.403 -34.38 1.85 -0.03|13.792 49.31 1.86 -0.19|8.375 -59.51 1.86 1.28|17.622 -43.00 1.87 0.40|5.992 44.95 1.90 0.03
16.811 -69.03 1.92 1.44|6.629 16.40 1.92 0.00|20.427 -56.74 1.94 -0.20|8.745 -54.71 1.96 0.04|6.378 -17.96 1.98 -0.23|9.460 -8.66 1.98 1.44|2.120 23.46 2.00 1.15|2.530 89.26 1.98 0.60
18.921 -26.30 2.02 -0.22|0.726 -17.99 2.02 1.02|1.162 35.62 2.05 1.58|0.140 29.09 2.06 -0.11|5.796 -9.67 2.06 -0.17|14.845 74.16 2.08 1.47|17.582 12.56 2.08 0.15|3.136 40.96 2.12 -0.05
11.818 14.57 2.13 0.09|12.692 -48.96 2.17 -0.01|20.370 40.26 2.20 0.68|9.133 -43.43 2.21 1.66|0.675 56.54 2.23 1.17|5.533 -0.30 2.23 -0.22|15.578 26.71 2.23 -0.02|17.943 51.49 2.23 1.52
13.399 54.93 2.27 0.02|0.153 59.15 2.27 0.34|8.060 -40.00 2.25 -0.26|9.285 -59.28 2.25 0.18|2.065 42.33 2.26 1.37|16.006 -22.62 2.32 -0.12|14.699 -47.39 2.30 -0.20|13.665 -53.47 2.30 -0.22
16.836 -34.29 2.29 1.15|11.031 56.38 2.37 -0.02|21.736 9.88 2.39 1.53|0.438 -42.31 2.38 1.09|17.708 -39.03 2.41 -0.22|11.897 53.69 2.44 0.00|7.402 -29.30 2.45 -0.08|0.945 60.72 2.47 -0.15
20.770 33.97 2.46 1.03|23.063 28.08 2.42 1.67|23.079 15.21 2.49 -0.04|3.038 4.09 2.53 1.64|17.173 -15.72 2.43 0.06|16.619 -10.57 2.56 0.02|9.368 -55.01 2.50 -0.18|12.263 57.03 3.31 0.08
10.333 19.84 2.08 1.13|11.235 20.52 2.56 0.12|5.545 -17.82 2.58 0.21|12.263 -17.54 2.59 -0.11|19.043 -29.88 2.59 0.08|15.283 -9.38 2.61 -0.11|15.738 6.43 2.65 1.17|1.911 20.81 2.64 0.13
5.995 37.21 2.62 -0.08|16.091 -19.81 2.62 -0.07|12.140 -50.72 2.60 -0.12|1.430 60.24 2.68 0.13|13.911 18.40 2.68 0.58|14.976 -43.13 2.68 -0.22|18.350 -29.83 2.70 1.38|19.771 10.61 2.72 1.52
5.590 -5.91 2.77 -0.24|17.507 52.30 2.79 0.98|12.252 -58.75 2.80 -0.23|3.791 24.11 2.87 -0.09|3.819 24.05 3.63 -0.09|3.747 24.11 3.70 -0.11|3.763 24.37 3.87 -0.07|3.772 23.95 4.18 -0.06
18.982 32.69 3.24 -0.05|18.835 33.36 3.45 0.00|1.907 63.67 3.38 -0.15|12.356 -60.40 3.59 1.42|5.586 9.93 3.33 -0.18|4.477 15.87 3.40 0.18|4.330 15.63 3.65 0.98|4.382 17.54 3.76 0.98|4.476 19.18 3.53 1.01|19.512 27.96 3.08 1.13`;

/** The Milky Way's pole, the direction of its centre, and the pole of the ecliptic, in scene axes. */
export const GALACTIC_POLE = [-0.86767, 0.45598, 0.19808] as const;
export const GALACTIC_CENTRE = [-0.05488, -0.48384, 0.87344] as const;
export const ECLIPTIC_POLE = [0, 0.917482, 0.397777] as const;

/** A seeded generator, so the star field is the same on every load. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Rough black-body tint for a B−V index, brightest channel 1. */
function tint(bv: number): [number, number, number] {
  const t = Math.min(1, Math.max(0, (bv + 0.3) / 2));
  const r = 0.62 + 0.75 * t, g = 0.78 + 0.32 * Math.sin(Math.PI * Math.min(1, t * 0.9 + 0.1)) - 0.30 * t * t, b = 1.25 - 0.95 * t;
  const most = Math.max(r, g, b);
  return [r / most, g / most, b / most];
}

export interface Star {
  readonly direction: readonly [number, number, number];
  readonly magnitude: number;
  /** Tint, brightest channel 1. */
  readonly colour: readonly [number, number, number];
}

/** A unit direction in scene axes for a right ascension (hours) and declination (degrees). */
export function starDirection(raHours: number, decDeg: number): [number, number, number] {
  const ra = raHours * Math.PI / 12, dec = decDeg * Math.PI / 180;
  return [Math.cos(dec) * Math.cos(ra), Math.sin(dec), -Math.cos(dec) * Math.sin(ra)];
}

/** The bright stars first, then `faint` scattered ones between `brightest` and `limit` magnitude. */
export function starField(faint: number, brightest = 3.6, limit = 6.6): Star[] {
  const stars = BRIGHT.trim().split(/[|\n]/).map((row): Star => {
    const [ra, dec, magnitude, bv] = row.trim().split(/\s+/).map(Number) as [number, number, number, number];
    return { direction: starDirection(ra, dec), magnitude, colour: tint(bv) };
  });
  const next = random(20261222), [px, py, pz] = GALACTIC_POLE;
  for (let made = 0; made < faint;) {
    const y = 2 * next() - 1, angle = 2 * Math.PI * next(), r = Math.sqrt(1 - y * y);
    const x = r * Math.cos(angle), z = r * Math.sin(angle);
    if (next() > 0.22 + 0.78 * Math.exp(-Math.abs(x * px + y * py + z * pz) / 0.22)) continue;
    // About three times as many stars for every magnitude fainter.
    const magnitude = Math.max(brightest, limit + Math.log10(Math.max(1e-6, next())) / 0.52);
    stars.push({ direction: [x, y, z], magnitude, colour: tint(-0.2 + 1.7 * next() ** 1.6) });
    made += 1;
  }
  return stars;
}
