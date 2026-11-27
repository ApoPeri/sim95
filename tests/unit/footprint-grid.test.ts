import assert from "node:assert/strict";
import { test } from "node:test";
import { sampleGridField } from "../../src/core/sensors/footprint-grid.ts";

const DEG = Math.PI / 180;
// A disc of radius 4° in a flat latitude/longitude plane around (10°, 20°), valued by distance.
const centre = { lat: 10 * DEG, lon: 20 * DEG };
const radius = 4 * DEG;
const distance = (lat: number, lon: number): number => Math.hypot(lat - centre.lat, lon - centre.lon);
const disc = (stepDeg: number) => sampleGridField<number>({
  latMinDeg: 5, latMaxDeg: 15, lonMinDeg: 15, lonMaxDeg: 25, stepDeg,
  inside: (lat, lon) => distance(lat, lon) <= radius,
  value: (lat, lon) => distance(lat, lon) / DEG,
});

const meshArea = (field: ReturnType<typeof disc>): number => {
  const { vertices, triangles } = field.mesh;
  let area = 0;
  for (let index = 0; index < triangles.length; index += 3) {
    const [a, b, c] = [vertices[triangles[index]!]!, vertices[triangles[index + 1]!]!, vertices[triangles[index + 2]!]!];
    area += Math.abs((b.latitudeRad - a.latitudeRad) * (c.longitudeRad - a.longitudeRad) - (c.latitudeRad - a.latitudeRad) * (b.longitudeRad - a.longitudeRad)) / 2;
  }
  return area;
};

test("a grid field is meshed right up to the footprint's edge, not to the grid's staircase", () => {
  const field = disc(1);
  const exact = Math.PI * radius * radius;
  // A coarse 1° grid inscribes a polygon whose vertices lie on the circle: within a few percent.
  assert.ok(Math.abs(meshArea(field) - exact) / exact < 0.03, `area ${meshArea(field) / exact}`);
  const edge = field.mesh.vertices.slice(field.nodes.length);
  assert.ok(edge.length > 20, "has edge crossings");
  for (const vertex of edge) {
    assert.ok(Math.abs(distance(vertex.latitudeRad, vertex.longitudeRad) - radius) < 1 * DEG / 512, "edge vertex on the circle");
    assert.ok(Math.abs(vertex.value - 4) < 0.01, "edge vertex carries the field's value there");
  }
});

test("finer grids converge and every triangle references a real vertex", () => {
  const coarse = disc(1), fine = disc(0.25);
  const exact = Math.PI * radius * radius;
  assert.ok(Math.abs(meshArea(fine) - exact) < Math.abs(meshArea(coarse) - exact));
  for (const field of [coarse, fine]) {
    assert.equal(field.mesh.triangles.length % 3, 0);
    for (const index of field.mesh.triangles) assert.ok(index >= 0 && index < field.mesh.vertices.length);
  }
});

test("points with no value are left out of the mesh, and an empty footprint gives an empty mesh", () => {
  const holed = sampleGridField<number>({
    latMinDeg: 0, latMaxDeg: 4, lonMinDeg: 0, lonMaxDeg: 4, stepDeg: 1,
    inside: (lat, lon) => lat >= -1e-9 && lat <= 4 * DEG + 1e-9 && lon >= -1e-9 && lon <= 4 * DEG + 1e-9, value: (lat, lon) => (Math.round(lat / DEG) === 2 && Math.round(lon / DEG) === 2 ? null : 1),
  });
  assert.equal(holed.nodes.length, 24);
  const empty = sampleGridField<number>({ latMinDeg: 0, latMaxDeg: 4, lonMinDeg: 0, lonMaxDeg: 4, stepDeg: 1, inside: () => false, value: () => 1 });
  assert.equal(empty.mesh.triangles.length, 0);
});
