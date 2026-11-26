import { DEG_TO_RAD, TAU } from "../constants.ts";
import type { CoverageResult } from "./coverage.ts";
import { geodeticToEcef } from "../frames/geodesy.ts";

export interface CoverageSurface {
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
  const bands: number[][] = Array.from({ length: bandCount }, () => []);
  cells.forEach((cell, index) => bands[bandOf(cell.latitudeRad)]!.push(index));
  const cellSpacingRad = Math.max(result.options.gridStepRad, segmentRad);

  const nearestCell = (latitudeRad: number, longitudeRad: number): number => {
    const weight = Math.abs(Math.cos(latitudeRad)) < 1e-6 ? 0 : Math.abs(Math.cos(latitudeRad));
    let best = -1;
    let bestDistance = Infinity;
    for (let reach = 1; best < 0 || reach <= 2; reach += 1) {
      const radius = Math.ceil((reach * cellSpacingRad) / (Math.PI / bandCount));
      const center = bandOf(latitudeRad);
      for (let band = Math.max(0, center - radius); band <= Math.min(bandCount - 1, center + radius); band += 1) {
        for (const index of bands[band]!) {
          const cell = cells[index]!;
          const dLat = cell.latitudeRad - latitudeRad;
          const dLon = Math.abs(cell.longitudeRad - longitudeRad) % TAU;
          const wrapped = Math.min(dLon, TAU - dLon) * weight;
          const distance = dLat * dLat + wrapped * wrapped;
          if (distance < bestDistance) { bestDistance = distance; best = index; }
        }
      }
      if (radius >= bandCount) break;
    }
    return best;
  };

  const positions: number[] = [];
  const vertexCell: number[] = [];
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
      const position = geodeticToEcef({ latitudeRad: Math.max(-Math.PI / 2, Math.min(Math.PI / 2, latitudeRad)), longitudeRad: wrappedLongitude, heightM: 0 });
      const vertex = vertexCell.length;
      positions.push(position[0], position[1], position[2]);
      vertexCell.push(cells.length ? nearestCell(latitudeRad, wrappedLongitude) : -1);
      row.push(vertex);
      if (pole) poleVertex = vertex;
    }
    grid.push(row);
  }

  const indices: number[] = [];
  for (let latIndex = 0; latIndex < latSegments; latIndex += 1) {
    for (let lonIndex = 0; lonIndex < lonSegments; lonIndex += 1) {
      const v00 = grid[latIndex]![lonIndex]!;
      const v10 = grid[latIndex + 1]![lonIndex]!;
      const v01 = grid[latIndex]![lonIndex + 1]!;
      const v11 = grid[latIndex + 1]![lonIndex + 1]!;
      if (v00 !== v10 && v10 !== v11 && v00 !== v11) indices.push(v00, v10, v11);
      if (v00 !== v11 && v11 !== v01 && v00 !== v01) indices.push(v00, v11, v01);
    }
  }
  return { positionsEcefM: Float64Array.from(positions), vertexCell: Int32Array.from(vertexCell), indices: Uint32Array.from(indices), vertexCount: vertexCell.length };
}
