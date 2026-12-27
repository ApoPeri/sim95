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

test("a polygonal region keeps only the surface triangles centred inside it", () => {
  const box = result([{ latitudeDeg: 0, longitudeDeg: 0 }], [-30, 30, -30, 30]);
  const polygon = [[-20, -20], [-20, 20], [20, 0]].map(([lat, lon]) => [lat! * DEG_TO_RAD, lon! * DEG_TO_RAD] as const);
  const whole = buildCoverageSurface(box, 2 * DEG_TO_RAD);
  const clipped = buildCoverageSurface({ ...box, options: { ...box.options, polygon } }, 2 * DEG_TO_RAD);
  assert.ok(clipped.indices.length > 0 && clipped.indices.length < whole.indices.length);
  // A 40°-wide, 40°-tall triangle is 800 deg² of a 3600 deg² box: about 2/9 of the triangles.
  const share = clipped.indices.length / whole.indices.length;
  assert.ok(share > 0.18 && share < 0.27, `share ${share}`);
});

test("a polygon over the ±180° meridian keeps the surface triangles centred inside it", () => {
  const box = result([{ latitudeDeg: 0, longitudeDeg: 180 }], [-30, 30, 150, -150]);
  const polygon = [[-20, 160], [-20, -160], [20, 180]].map(([lat, lon]) => [lat! * DEG_TO_RAD, lon! * DEG_TO_RAD] as const);
  const whole = buildCoverageSurface(box, 2 * DEG_TO_RAD);
  const clipped = buildCoverageSurface({ ...box, options: { ...box.options, polygon } }, 2 * DEG_TO_RAD);
  // The same triangle on the prime meridian keeps the same triangles, turned half way round.
  const prime = result([{ latitudeDeg: 0, longitudeDeg: 0 }], [-30, 30, -30, 30]);
  const primePolygon = [[-20, -20], [-20, 20], [20, 0]].map(([lat, lon]) => [lat! * DEG_TO_RAD, lon! * DEG_TO_RAD] as const);
  const primeClipped = buildCoverageSurface({ ...prime, options: { ...prime.options, polygon: primePolygon } }, 2 * DEG_TO_RAD);
  assert.equal(whole.indices.length, buildCoverageSurface(prime, 2 * DEG_TO_RAD).indices.length);
  assert.equal(clipped.indices.length, primeClipped.indices.length);
  // Every kept triangle lies near the meridian, none far round the globe.
  for (let index = 0; index < clipped.indices.length; index += 1) {
    const vertex = clipped.indices[index]!;
    const x = surfaceX(clipped, vertex);
    assert.ok(x < 0, "kept triangles face the ±180° meridian (negative ECEF x)");
  }
});

function surfaceX(surface: ReturnType<typeof buildCoverageSurface>, vertex: number): number { return surface.positionsEcefM[vertex * 3]!; }

test("every point of the surface takes the nearest cell of all", () => {
  const cells = Array.from({ length: 36 }, (_, row) => Array.from({ length: 1 + Math.round(70 * Math.cos((row * 5 - 87.5) * DEG_TO_RAD)) }, (_, k, count = 1 + Math.round(70 * Math.cos((row * 5 - 87.5) * DEG_TO_RAD))) => ({ latitudeDeg: row * 5 - 87.5, longitudeDeg: (k + 0.3) * 360 / count - 180 }))).flat();
  const surface = buildCoverageSurface(result(cells), 6 * DEG_TO_RAD);
  const away = (cell: { latitudeDeg: number; longitudeDeg: number }, latitudeDeg: number, longitudeDeg: number) => { const across = Math.abs(cell.longitudeDeg - longitudeDeg) % 360; return Math.hypot(cell.latitudeDeg - latitudeDeg, Math.min(across, 360 - across) * Math.cos(latitudeDeg * DEG_TO_RAD)); };
  for (let vertex = 0; vertex < surface.vertexCount; vertex += 1) {
    const [x, y, z] = [0, 1, 2].map(axis => surface.positionsEcefM[vertex * 3 + axis]!) as [number, number, number];
    const latitudeDeg = Math.atan2(z / 0.99330562, Math.hypot(x, y)) / DEG_TO_RAD, longitudeDeg = Math.atan2(y, x) / DEG_TO_RAD;
    const nearest = Math.min(...cells.map(cell => away(cell, latitudeDeg, longitudeDeg)));
    assert.ok(away(cells[surface.vertexCell[vertex]!]!, latitudeDeg, longitudeDeg) <= nearest + 1e-4, `${latitudeDeg} ${longitudeDeg}`);
  }
});
