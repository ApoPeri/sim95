/** Places worth a picture, for the imaging window's buttons: the width is what shows them well. */
export const PLACES: readonly { readonly name: string; readonly place: string; readonly sizeM: number }[] = [
  { name: "London", place: "51.5007, -0.1246", sizeM: 800 },
  { name: "Paris", place: "48.8584, 2.2945", sizeM: 1000 },
  { name: "New York", place: "40.7060, -74.0110", sizeM: 1200 },
  { name: "Golden Gate", place: "37.8120, -122.4775", sizeM: 2400 },
  { name: "Venice", place: "45.4335, 12.3380", sizeM: 1200 },
  { name: "Dubai", place: "25.1972, 55.2744", sizeM: 1200 },
  { name: "Tokyo", place: "35.6586, 139.7454", sizeM: 1000 },
  { name: "Sydney", place: "-33.8568, 151.2153", sizeM: 1200 },
];

/** Sun elevation and exposure for each choice of light; null leaves the Sun where it is. */
export const LIGHTS: Readonly<Record<string, { readonly sunDeg: number; readonly exposure: string } | null>> = {
  real: null, midday: { sunDeg: 60, exposure: "light" }, low: { sunDeg: 14, exposure: "light" }, night: { sunDeg: -30, exposure: "night" },
};
/** Visibility, km, cloud, %, and wind, m/s. */
export const WEATHERS: Readonly<Record<string, readonly [number, number, number]>> = { clear: [23, 0, 5], haze: [6, 0, 3], cloud: [23, 40, 7], wind: [30, 5, 14] };
