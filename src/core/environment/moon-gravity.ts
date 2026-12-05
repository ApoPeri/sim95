// The Moon's gravity field to degree and order 3, fully normalized.
//
// Low-degree terms of the Lunar Prospector LP150Q field (Konopliv et al. 2001), given there
// unnormalized as J2 = 2.0321e-4, J3 = 8.4759e-6, C22 = 2.2382e-5, C31 = 2.8480e-5,
// S31 = 5.8915e-6, C32 = 4.8449e-6, S32 = 1.6844e-6, C33 = 1.7131e-6, S33 = -2.4744e-7, and
// normalized here with normalizationFactor (gravity-field.ts). They hold to a few percent in the
// GRAIL fields too. J2 and C22 set the slow turning of a lunar orbit's plane and periapsis;
// J3 and the degree-3 terms shift its eccentricity. The field is referred to the Moon's
// principal axes, about 0.02° from the mean-Earth axes of moon-orientation.ts: well below what
// degree 3 can tell apart. The mass concentrations under the maria need degree 50 and more,
// which this field does not carry: very low orbits (below about 100 km) decay and crash in
// reality on time scales this field does not show.
import type { GravityFieldCoefficients } from "./egm96.ts";
import { normalizationFactor } from "./gravity-field.ts";
import { MOON_GM_M3_S2 } from "./moon.ts";

const unnormalized: readonly (readonly [number, number, number, number])[] = [
  // n, m, C, S
  [2, 0, -2.0321e-4, 0],
  [2, 2, 2.2382e-5, 0],
  [3, 0, -8.4759e-6, 0],
  [3, 1, 2.8480e-5, 5.8915e-6],
  [3, 2, 4.8449e-6, 1.6844e-6],
  [3, 3, 1.7131e-6, -2.4744e-7],
];

function build(): GravityFieldCoefficients {
  const maxDegree = 3;
  const size = ((maxDegree + 1) * (maxDegree + 2)) / 2;
  const normalizedC = new Array<number>(size).fill(0);
  const normalizedS = new Array<number>(size).fill(0);
  normalizedC[0] = 1;
  for (const [n, m, c, s] of unnormalized) {
    const index = (n * (n + 1)) / 2 + m;
    normalizedC[index] = c / normalizationFactor(n, m);
    normalizedS[index] = s / normalizationFactor(n, m);
  }
  return { name: "LP150Q (degree 3)", gmM3S2: MOON_GM_M3_S2, radiusM: 1738000, maxDegree, normalizedC, normalizedS };
}

export const MOON_GRAVITY: GravityFieldCoefficients = build();
