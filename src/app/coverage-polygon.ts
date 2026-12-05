// The coverage panel's polygon region, kept as text: one "latitude, longitude" vertex per line,
// in degrees, so it can be typed or pasted as well as drawn on the globe. Each edge runs the
// shorter way round in longitude, as coverage reads it (coverage.ts), so a polygon may cross the
// ±180° meridian; it may not circle a pole.
import { regionPolygonCirclesPole } from "../core/access/coverage.ts";

const DEG = Math.PI / 180;

/** Vertices as [latitude, longitude] in degrees, or an error naming the first bad line. */
export function parseCoveragePolygon(text: string): readonly (readonly [number, number])[] {
  const vertices: [number, number][] = [];
  text.split(/\r?\n|;/).map(line => line.trim()).filter(line => line !== "").forEach((line, index) => {
    const parts = line.split(/[,\s]+/).filter(Boolean).map(Number);
    if (parts.length !== 2 || !parts.every(Number.isFinite)) throw new RangeError(`Polygon point ${index + 1}: enter "latitude, longitude" in degrees`);
    const [lat, lon] = parts as [number, number];
    if (Math.abs(lat) > 90) throw new RangeError(`Polygon point ${index + 1}: latitude must be within ±90°`);
    if (Math.abs(lon) > 180) throw new RangeError(`Polygon point ${index + 1}: longitude must be within ±180°`);
    vertices.push([lat, lon]);
  });
  if (vertices.length < 3) throw new RangeError("A coverage polygon needs at least three points");
  if (regionPolygonCirclesPole(vertices.map(([lat, lon]) => [lat * DEG, lon * DEG] as const))) {
    throw new RangeError("A coverage polygon may not circle a pole (each edge runs the shorter way round); use the Custom region for a latitude band");
  }
  return vertices;
}

/** A longitude in degrees brought within [-180, 180]; ±180 themselves are kept. */
export function wrapLongitudeDeg(longitudeDeg: number): number {
  let wrapped = longitudeDeg;
  while (wrapped > 180) wrapped -= 360;
  while (wrapped < -180) wrapped += 360;
  return wrapped;
}

/**
 * The vertices with continuous longitudes, degrees: each edge the shorter way round, so a polygon
 * over the ±180° meridian runs past ±180° instead of jumping. The first vertex is unchanged.
 */
export function unwrapPolygonDeg(vertices: readonly (readonly [number, number])[]): [number, number][] {
  const ring: [number, number][] = [];
  for (const [lat, lon] of vertices) {
    const previous = ring.at(-1);
    ring.push([lat, previous ? previous[1] + (lon - previous[1]) - 360 * Math.round((lon - previous[1]) / 360) : lon]);
  }
  return ring;
}

/**
 * The bounding box of polygon vertices in degrees, as [south, north, west, east]. Over the ±180°
 * meridian west is greater than east (both within ±180°), as the coverage bounds read it.
 */
export function polygonBounds(vertices: readonly (readonly [number, number])[]): readonly [number, number, number, number] {
  const ring = unwrapPolygonDeg(vertices);
  const lats = ring.map(vertex => vertex[0]);
  const lons = ring.map(vertex => vertex[1]);
  const south = Math.min(...lats), north = Math.max(...lats);
  const west = Math.min(...lons), east = Math.max(...lons);
  if (east - west >= 360) return [south, north, -180, 180];
  if (west >= -180 && east <= 180) return [south, north, west, east];
  return [south, north, wrapLongitudeDeg(west), wrapLongitudeDeg(east)];
}
