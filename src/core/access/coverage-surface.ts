import { DEG_TO_RAD, TAU } from "../constants.ts";
import { insideRegionPolygon, type CoverageResult } from "./coverage.ts";
import { geodeticToEcef } from "../frames/geodesy.ts";
import { MOON_RADIUS_M } from "../environment/moon.ts";
import { selenographicToMoonFixed } from "../environment/moon-orientation.ts";

export interface CoverageSurface {
  /** Body-fixed vertex positions: ECEF, or Moon-fixed for a coverage run on the Moon. */
  readonly positionsEcefM: Float64Array;
  readonly vertexCell: Int32Array;
  readonly indices: Uint32Array;
  readonly vertexCount: number;
}

export function buildCoverageSurface(result: CoverageResult, segmentRad = 2 * DEG_TO_RAD): CoverageSurface {
  const { latitudeMinRad, latitudeMaxRad, longitudeMinRad } = result.options;
  let longitudeSpanRad = result.options.longitudeMaxRad - longitudeMinRad;
  if (longitudeSpanRad <= 0) longitudeSpanRad += TAU;
  const latSegments = Math.max(1, Math.ceil((latitudeMaxRad - latitudeMinRad) / segmentRad));
  const lonSegments = Math.max(1, Math.ceil(longitudeSpanRad / segmentRad));
  const cells = result.cells;

  const bandCount = Math.max(1, Math.ceil(Math.PI / segmentRad));
  const bandOf = (latitudeRad: number): number => Math.min(bandCount - 1, Math.max(0, Math.floor((latitudeRad + Math.PI / 2) / Math.PI * bandCount)));
  // Each band's cells in their own order, with how far north and south they reach.
  const bands = Array.from({ length: bandCount }, () => ({ cells: [] as number[], latitudes: [] as number[], longitudes: [] as number[], south: Infinity, north: -Infinity }));
  cells.forEach(({ latitudeRad, longitudeRad }, index) => {
    const band = bands[bandOf(latitudeRad)]!;
    band.cells.push(index); band.latitudes.push(latitudeRad); band.longitudes.push(longitudeRad);
    band.south = Math.min(band.south, latitudeRad); band.north = Math.max(band.north, latitudeRad);
  });
  const cellSpacingRad = Math.max(result.options.gridStepRad, segmentRad);

  const nearestCell = (latitudeRad: number, longitudeRad: number): number => {
    const weight = Math.abs(Math.cos(latitudeRad)) < 1e-6 ? 0 : Math.abs(Math.cos(latitudeRad));
    let best = -1;
    let bestDistance = Infinity;
    // How near the nearest cell of the point's own band is: bands further off than that by latitude alone hold no nearer one.
    let bound = Infinity;
    const center = bandOf(latitudeRad);
    const scan = (band: typeof bands[number], choose: boolean): void => {
      const { latitudes, longitudes } = band;
      for (let at = 0; at < latitudes.length; at += 1) {
        const dLat = latitudes[at]! - latitudeRad;
        const dLon = Math.abs(longitudes[at]! - longitudeRad) % TAU;
        const wrapped = Math.min(dLon, TAU - dLon) * weight;
        const distance = dLat * dLat + wrapped * wrapped;
        if (distance < bound) bound = distance;
        if (choose && distance < bestDistance) { bestDistance = distance; best = band.cells[at]!; }
      }
    };
    scan(bands[center]!, false);
    let from = 0, to = -1;
    for (let reach = 1; best < 0 || reach <= 2; reach += 1) {
      const radius = Math.ceil((reach * cellSpacingRad) / (Math.PI / bandCount)), first = Math.max(0, center - radius), last = Math.min(bandCount - 1, center + radius);
      for (let at = first; at <= last; at += 1) {
        if (at >= from && at <= to) continue; // looked through at the last reach
        const band = bands[at]!, away = Math.max(0, band.south - latitudeRad, latitudeRad - band.north);
        if (away * away <= bound) scan(band, true);
      }
      from = first; to = last;
      if (radius >= bandCount) break;
    }
    return best;
  };

  const positions: number[] = [];
  const vertexCell: number[] = [];
  const vertexLatLon: number[] = [];
  const grid: number[][] = [];
  for (let latIndex = 0; latIndex <= latSegments; latIndex += 1) {
    const latitudeRad = latitudeMinRad + (latIndex / latSegments) * (latitudeMaxRad - latitudeMinRad);
    const row: number[] = [];
    const pole = Math.abs(Math.cos(latitudeRad)) < 1e-6;
    let poleVertex = -1;
    for (let lonIndex = 0; lonIndex <= lonSegments; lonIndex += 1) {
      if (pole && poleVertex >= 0) { row.push(poleVertex); continue; }
      const longitudeRad = pole ? longitudeMinRad + longitudeSpanRad / 2 : longitudeMinRad + (lonIndex / lonSegments) * longitudeSpanRad;
      const wrappedLongitude = longitudeRad > Math.PI ? longitudeRad - TAU : longitudeRad;
      const clampedLatitude = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, latitudeRad));
      const position = result.options.body === "moon" ? selenographicToMoonFixed(clampedLatitude, wrappedLongitude, 0, MOON_RADIUS_M)
        : geodeticToEcef({ latitudeRad: clampedLatitude, longitudeRad: wrappedLongitude, heightM: 0 });
      const vertex = vertexCell.length;
      positions.push(position[0], position[1], position[2]);
      // Unwrapped, so a triangle over the ±180° meridian has a centre between its corners.
      vertexLatLon.push(latitudeRad, longitudeRad);
      vertexCell.push(cells.length ? nearestCell(latitudeRad, wrappedLongitude) : -1);
      row.push(vertex);
      if (pole) poleVertex = vertex;
    }
    grid.push(row);
  }

  // A polygonal region keeps the triangles whose centre lies inside it.
  const polygon = result.options.polygon;
  const keep = (a: number, b: number, c: number): boolean => !polygon || insideRegionPolygon(polygon,
    (vertexLatLon[a * 2]! + vertexLatLon[b * 2]! + vertexLatLon[c * 2]!) / 3, (vertexLatLon[a * 2 + 1]! + vertexLatLon[b * 2 + 1]! + vertexLatLon[c * 2 + 1]!) / 3);
  const indices: number[] = [];
  for (let latIndex = 0; latIndex < latSegments; latIndex += 1) {
    for (let lonIndex = 0; lonIndex < lonSegments; lonIndex += 1) {
      const v00 = grid[latIndex]![lonIndex]!;
      const v10 = grid[latIndex + 1]![lonIndex]!;
      const v01 = grid[latIndex]![lonIndex + 1]!;
      const v11 = grid[latIndex + 1]![lonIndex + 1]!;
      if (v00 !== v10 && v10 !== v11 && v00 !== v11 && keep(v00, v10, v11)) indices.push(v00, v10, v11);
      if (v00 !== v11 && v11 !== v01 && v00 !== v01 && keep(v00, v11, v01)) indices.push(v00, v11, v01);
    }
  }
  return { positionsEcefM: Float64Array.from(positions), vertexCell: Int32Array.from(vertexCell), indices: Uint32Array.from(indices), vertexCount: vertexCell.length };
}
