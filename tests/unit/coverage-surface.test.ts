import assert from "node:assert/strict";
import test from "node:test";
import { DEG_TO_RAD, WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../../src/core/constants.ts";
import type { CoverageResult } from "../../src/core/access/coverage.ts";
import { buildCoverageSurface } from "../../src/core/access/coverage-surface.ts";
import { magnitude } from "../../src/core/vector.ts";

function result(cells: { latitudeDeg: number; longitudeDeg: number }[], bounds = [-90, 90, -180, 180]): CoverageResult {
  return {
    options: { startUnixS: 0, durationS: 60, stepS: 60, gridStepRad: 10 * DEG_TO_RAD, latitudeMinRad: bounds[0]! * DEG_TO_RAD, latitudeMaxRad: bounds[1]! * DEG_TO_RAD, longitudeMinRad: bounds[2]! * DEG_TO_RAD, longitudeMaxRad: bounds[3]! * DEG_TO_RAD, minimumElevationRad: 0, useSensors: false },
    sampleCount: 1,
    cells: cells.map(cell => ({ latitudeRad: cell.latitudeDeg * DEG_TO_RAD, longitudeRad: cell.longitudeDeg * DEG_TO_RAD, accessCount: 0, coverageFraction: 0, maxGapS: 0, meanTimeToAccessS: 0, ageOfDataS: null, lastAccessUnixS: null, visits: 0 })),
  } as unknown as CoverageResult;
}

test("global surface is a closed lat/lon shell on the ellipsoid with collapsed poles", () => {
  const surface = buildCoverageSurface(result([{ latitudeDeg: 0, longitudeDeg: 0 }]), 10 * DEG_TO_RAD);
  assert.equal(surface.vertexCount, 17 * 37 + 2);
  assert.equal(surface.indices.length % 3, 0);
  assert.ok(Math.max(...surface.indices) < surface.vertexCount);
  for (let index = 0; index < surface.vertexCount; index += 1) {
    const radius = magnitude([surface.positionsEcefM[index * 3]!, surface.positionsEcefM[index * 3 + 1]!, surface.positionsEcefM[index * 3 + 2]!]);
    assert.ok(radius >= WGS84_SEMI_MINOR_AXIS_M - 1 && radius <= WGS84_SEMI_MAJOR_AXIS_M + 1);
  }
});

test("vertices take the nearest cell, wrapping across the antimeridian", () => {
  const surface = buildCoverageSurface(result([{ latitudeDeg: 0, longitudeDeg: 179 }, { latitudeDeg: 0, longitudeDeg: 0 }, { latitudeDeg: 60, longitudeDeg: 90 }]), 10 * DEG_TO_RAD);
  const vertexAt = (latitudeDeg: number, longitudeDeg: number): number => {
    const row = Math.round((latitudeDeg + 90) / 10);
    const rowStart = row === 0 ? 0 : 1 + (row - 1) * 37;
    return rowStart + Math.round((longitudeDeg + 180) / 10);
  };
  assert.equal(surface.vertexCell[vertexAt(0, -180)], 0);
  assert.equal(surface.vertexCell[vertexAt(0, 10)], 1);
  assert.equal(surface.vertexCell[vertexAt(60, 80)], 2);
});
