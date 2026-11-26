import assert from "node:assert/strict";
import test from "node:test";
import { geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { groundSite, maybeVisibleFromSite, packedLineOfSight, packPositions, rangeNeighbors } from "../../src/core/network/link-geometry.ts";
import { routeNetwork, type NetworkEdge } from "../../src/core/network/network.ts";
import { hasEarthLineOfSight, observeGroundStation } from "../../src/core/environment/observation.ts";
import type { Vector3 } from "../../src/core/types.ts";
import { magnitude, subtract } from "../../src/core/vector.ts";

// Deterministic pseudo-random shell of points between LEO and MEO.
function shell(count: number, seed = 7): Vector3[] {
  let state = seed;
  const next = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
  return Array.from({ length: count }, () => {
    const z = next() * 2 - 1;
    const longitude = next() * 2 * Math.PI;
    const radius = 6.8e6 + next() * 1.5e7;
    const r = Math.sqrt(1 - z * z);
    return [radius * r * Math.cos(longitude), radius * r * Math.sin(longitude), radius * z];
  });
}

test("spatial-hash range neighbours match brute force exactly, sorted by (range, index)", () => {
  const points = shell(400);
  const packed = packPositions(points);
  for (const maxRangeM of [5e5, 2e6, 8e6, 6e7]) {
    const result = rangeNeighbors(packed, maxRangeM);
    for (let i = 0; i < points.length; i += 1) {
      const expected = points.map((point, j) => ({ j, rangeM: magnitude(subtract(point, points[i]!)) }))
        .filter(item => item.j !== i && item.rangeM <= maxRangeM)
        .sort((a, b) => a.rangeM - b.rangeM || a.j - b.j);
      assert.deepEqual(Array.from(result.index[i]!), expected.map(item => item.j));
      assert.deepEqual(Array.from(result.rangeM[i]!), expected.map(item => item.rangeM));
    }
  }
});

test("index-ordered neighbours honour the minimum range", () => {
  const points = shell(200, 3);
  const result = rangeNeighbors(packPositions(points), 4e6, 1e6, true);
  for (let i = 0; i < points.length; i += 1) {
    const expected = points.map((point, j) => [j, magnitude(subtract(point, points[i]!))] as const)
      .filter(([j, rangeM]) => j !== i && rangeM >= 1e6 && rangeM <= 4e6).map(([j]) => j);
    assert.deepEqual(Array.from(result.index[i]!), expected);
  }
});

test("packed line of sight agrees with hasEarthLineOfSight", () => {
  const points = shell(120, 11);
  const packed = packPositions(points);
  for (let i = 0; i < points.length; i += 1) {
    for (let j = 0; j < points.length; j += 1) assert.equal(packedLineOfSight(packed, i, j), hasEarthLineOfSight(points[i]!, points[j]!));
  }
});

test("ground-site prefilter never rejects a visible target", () => {
  const targets = shell(600, 5);
  for (const [latitudeDeg, longitudeDeg, maskDeg] of [[0, 0, 0], [45, -100, 10], [-70, 150, 5], [89.9, 20, 0], [90, 0, 30]] as const) {
    const station = { latitudeRad: latitudeDeg * Math.PI / 180, longitudeRad: longitudeDeg * Math.PI / 180, heightM: 100, minimumElevationRad: maskDeg * Math.PI / 180 };
    const site = groundSite(station, geodeticToEcef(station));
    let kept = 0;
    for (const positionM of targets) {
      const visible = observeGroundStation(station, { frame: "ECEF", timeUnixS: 0, positionM, velocityMps: [0, 0, 0] }).visible;
      const maybe = maybeVisibleFromSite(site, positionM);
      if (visible) assert.ok(maybe, `visible target rejected at ${latitudeDeg},${longitudeDeg}`);
      if (maybe) kept += 1;
    }
    assert.ok(kept < targets.length * 0.7, "prefilter should discard most below-horizon targets");
  }
});

test("routing breaks equal-latency ties by node-ID sequence", () => {
  const edges: NetworkEdge[] = [];
  const unit = (fromId: string, toId: string): NetworkEdge => ({ fromId, toId, rangeM: 1, latencyS: 1, kind: "space" });
  for (let row = 0; row < 4; row += 1) for (let column = 0; column < 4; column += 1) {
    if (row < 3) edges.push(unit(`n${row}${column}`, `n${row + 1}${column}`));
    if (column < 3) edges.push(unit(`n${row}${column}`, `n${row}${column + 1}`));
  }
  assert.deepEqual(routeNetwork(edges, "n00", "n33")?.nodeIds, ["n00", "n01", "n02", "n03", "n13", "n23", "n33"]);
  assert.deepEqual(routeNetwork(edges, "n30", "n03")?.nodeIds, ["n30", "n20", "n10", "n00", "n01", "n02", "n03"]);
});
