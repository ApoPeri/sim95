import assert from "node:assert/strict";
import test from "node:test";
import { ecefToEci, earthRotationAngle } from "../../src/core/frames/frames.ts";
import { ecefToGeodetic, geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { buildNetwork, routeNetwork } from "../../src/core/network/network.ts";
import type { NetworkEdge, NetworkOptions } from "../../src/core/network/network.ts";
import { hasEarthLineOfSight } from "../../src/core/environment/observation.ts";
import { magnitude, subtract } from "../../src/core/vector.ts";
import type { CartesianState, GroundAsset, Mission, MissionSnapshot, Vector3 } from "../../src/core/types.ts";

const a = 6378137;
const b = 6356752.314245179;
const timeUnixS = 946728000;
const options: NetworkOptions = { maxRangeM: 50000000, maxLinksPerSatellite: 64, processingDelayS: 0.002 };
const station: GroundAsset = {
  id: "site",
  name: "Equatorial site",
  position: { latitudeRad: 0, longitudeRad: 0, heightM: 0, minimumElevationRad: 0 },
};

function near(actual: number, expected: number, tolerance = 1e-12): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

function fixture(positions: readonly (readonly [string, Vector3])[], stations: readonly GroundAsset[] = []): { mission: Mission; snapshot: MissionSnapshot } {
  const mission: Mission = {
    version: 1,
    name: "Analytical network",
    epochUnixS: timeUnixS - 60,
    satellites: positions.map(([id]) => ({
      id,
      name: id,
      color: "#ffffff",
      groupId: null,
      propagator: "twoBody",
      orbit: { semiMajorAxisM: a + 500000, eccentricity: 0, inclinationRad: 0, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: timeUnixS - 60 },
      sensors: [{ id: `${id}-away`, name: "Looks away from Earth", geometry: { shape: "cone", halfAngleRad: 0.001 }, pointing: { mode: "zenith" } }],
    })),
    stations,
    groups: [],
    movers: [],
  };
  const snapshot: MissionSnapshot = {
    timeUnixS,
    earthAngleRad: earthRotationAngle(timeUnixS),
    satellites: positions.map(([id, positionM]) => {
      const ecef: CartesianState<"ECEF"> = { frame: "ECEF", timeUnixS, positionM, velocityMps: [0, 0, 0] };
      return { id, ecef, eci: ecefToEci(ecef), subSatellite: ecefToGeodetic(positionM) };
    }),
    stations: stations.map(({ id, position }) => {
      const ecefPositionM = geodeticToEcef(position);
      return { id, ecefPositionM, eciPositionM: ecefToEci({ frame: "ECEF", timeUnixS, positionM: ecefPositionM, velocityMps: [0, 0, 0] }).positionM };
    }),
    movers: [],
  };
  return { mission, snapshot };
}

function edge(fromId: string, toId: string, latencyS: number, rangeM = 100): NetworkEdge {
  return { fromId, toId, latencyS, rangeM, kind: "space" };
}

function freezeDeep(value: unknown): void {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
}

test("space links use analytical separation, inclusive range, and one processing delay per undirected edge", () => {
  const { mission, snapshot } = fixture([["B", [a + 500000, 4000, 0]], ["A", [a + 500000, 0, 3000]]]);
  const edges = buildNetwork(mission, snapshot, { ...options, maxRangeM: 5000 });
  assert.deepEqual(edges, [{ fromId: "A", toId: "B", kind: "space", rangeM: 5000, latencyS: 5000 / 299792458 + 0.002 }]);
  assert.deepEqual(buildNetwork(mission, snapshot, { ...options, maxRangeM: 4999 }), []);
  const reverse = routeNetwork(edges, "B", "A");
  assert.ok(reverse);
  assert.deepEqual(reverse.nodeIds, ["B", "A"]);
  assert.equal(reverse.edgeCount, 1);
  near(reverse.latencyS, 5000 / 299792458 + 0.002);
});

test("Earth blocks antipodal satellites despite a permissive maximum range", () => {
  const { mission, snapshot } = fixture([["A", [a + 500000, 0, 0]], ["B", [-a - 500000, 0, 0]]]);
  assert.deepEqual(buildNetwork(mission, snapshot, options), []);
});

test("space LOS uses the WGS84 polar ellipsoid, permits tangency, and blocks a sub-tangent chord", () => {
  for (const [height, expected] of [[b, 1], [(a + b) / 2, 1], [b - 1, 0]] as const) {
    const { mission, snapshot } = fixture([["A", [-10000, 0, height]], ["B", [10000, 0, height]]]);
    assert.equal(buildNetwork(mission, snapshot, options).length, expected);
  }
});

test("space caps select shortest candidates first and break equal-distance ties by canonical IDs", () => {
  const { mission, snapshot } = fixture([
    ["D", [a + 500000, 30, 0]], ["B", [a + 500000, 10, 0]], ["C", [a + 500000, 20, 0]], ["A", [a + 500000, 0, 0]],
  ]);
  const capped = { ...options, maxLinksPerSatellite: 1 };
  const edges = buildNetwork(mission, snapshot, capped);
  assert.deepEqual(edges.map(({ fromId, toId }) => [fromId, toId]), [["A", "B"], ["C", "D"]]);
  const reversedMission = { ...mission, satellites: [...mission.satellites].reverse() };
  const reversedSnapshot = { ...snapshot, satellites: [...snapshot.satellites].reverse() };
  assert.deepEqual(buildNetwork(reversedMission, reversedSnapshot, capped), edges);
  const twoLinks = buildNetwork(mission, snapshot, { ...options, maxLinksPerSatellite: 2 });
  assert.equal(twoLinks.length, 4);
  for (const satellite of mission.satellites) {
    assert.equal(twoLinks.filter(({ fromId, toId }) => fromId === satellite.id || toId === satellite.id).length, 2);
  }
});

test("every topology links as if all pairs in range had been listed and sorted", () => {
  let seed = 9;
  const random = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const scenes: Record<string, readonly (readonly [string, Vector3])[]> = {
    shell: Array.from({ length: 160 }, (_, k) => {
      const z = random() * 2 - 1, longitude = random() * 2 * Math.PI, radiusM = 6.9e6 + random() * 3e6, ring = Math.sqrt(1 - z * z);
      return [`s${String(k).padStart(3, "0")}`, [radiusM * ring * Math.cos(longitude), radiusM * ring * Math.sin(longitude), radiusM * z]];
    }),
    // A tight clump, one far away, and many at exactly equal distances.
    lattice: Array.from({ length: 125 }, (_, k) => [`s${String(k).padStart(3, "0")}`, k === 60 ? [3e8, 0, 0] : [7e6 + (k % 5) * 1000, (Math.floor(k / 5) % 5) * 1000, Math.floor(k / 25) * 1000]]),
  };
  for (const points of Object.values(scenes)) {
    const { mission, snapshot } = fixture(points as [string, Vector3][]);
    const n = points.length, clear = (i: number, j: number): boolean => hasEarthLineOfSight(points[i]![1], points[j]![1]);
    for (const maxRangeM of [1500, 1.2e6, 9e6, 1e9]) for (const maxLinksPerSatellite of [1, 3, 8]) {
      const near = points.map(([, from], i) => points.map(([, to], j) => ({ i, j, rangeM: magnitude(subtract(to, from)) }))
        .filter(item => item.j !== i && item.rangeM <= maxRangeM).sort((x, y) => x.rangeM - y.rangeM || x.j - y.j));
      const names = (pairs: readonly (readonly [number, number])[]): string[] => [...new Set(pairs.map(([i, j]) => [points[i]![0], points[j]![0]].sort().join(" ")))].sort();
      const capped = (candidates: readonly { i: number; j: number }[]): string[] => {
        const degree = new Array<number>(n).fill(0), linked = new Map<string, readonly [number, number]>();
        for (const { i, j } of candidates) {
          const key = `${Math.min(i, j)} ${Math.max(i, j)}`;
          if (degree[i]! >= maxLinksPerSatellite || degree[j]! >= maxLinksPerSatellite || linked.has(key) || !clear(i, j)) continue;
          linked.set(key, [i, j]); degree[i]! += 1; degree[j]! += 1;
        }
        return names([...linked.values()]);
      };
      const expected = {
        shortest_first: capped(near.flat().filter(({ i, j }) => i < j).sort((x, y) => x.rangeM - y.rangeM || x.i - y.i || x.j - y.j)),
        greedy: capped(near.flat()),
        grid: names(near.flatMap(row => row.slice(0, 4)).filter(({ i, j }) => clear(i, j)).map(({ i, j }) => [i, j] as const)),
      };
      for (const [topology, links] of Object.entries(expected)) {
        const edges = buildNetwork(mission, snapshot, { ...options, maxRangeM, maxLinksPerSatellite, topology: topology as "greedy" });
        assert.deepEqual(edges.map(({ fromId, toId }) => `${fromId} ${toId}`), links, `${topology}, ${maxRangeM} m, ${maxLinksPerSatellite} links`);
      }
    }
  }
});

test("ground links apply geometric elevation and range without any sensor or space-degree constraint", () => {
  const secondStation = { ...station, id: "site2" };
  const { mission, snapshot } = fixture([["A", [a + 1000, 0, 0]], ["B", [a + 1000, 10, 0]]], [secondStation, station]);
  const capped = { ...options, maxLinksPerSatellite: 1 };
  const edges = buildNetwork(mission, snapshot, capped);
  assert.equal(edges.filter(({ kind }) => kind === "space").length, 1);
  assert.equal(edges.filter(({ kind }) => kind === "ground").length, 4);
  assert.ok(edges.every(({ fromId, toId }) => !(fromId.startsWith("site") && toId.startsWith("site"))));
  const overhead = edges.find(({ fromId, toId }) => fromId === "A" && toId === "site");
  assert.ok(overhead);
  near(overhead.rangeM, 1000);
  near(overhead.latencyS, 1000 / 299792458 + options.processingDelayS);
  assert.deepEqual(buildNetwork({ ...mission, stations: [...mission.stations].reverse() }, { ...snapshot, stations: [...snapshot.stations].reverse() }, capped), edges);
  assert.equal(buildNetwork(mission, snapshot, { ...capped, maxRangeM: 1000 }).filter(({ kind }) => kind === "ground").length, 2);
  assert.equal(buildNetwork(mission, snapshot, { ...capped, maxRangeM: 999 }).filter(({ kind }) => kind === "ground").length, 0);
});

test("ground horizon and mask include their boundary, reject blocked or clear-below-mask geometry", () => {
  const cases: readonly (readonly [Vector3, GroundAsset, number])[] = [
    [[a, 1000, 0], station, 1],
    [[a, 1000, 0], { ...station, position: { ...station.position, minimumElevationRad: 0.001 } }, 0],
    [[a + 1000, 1000, 0], { ...station, position: { ...station.position, minimumElevationRad: Math.PI / 4 } }, 1],
    [[a + 999, 1000, 0], { ...station, position: { ...station.position, minimumElevationRad: Math.PI / 4 } }, 0],
    [[-a - 500000, 0, 0], station, 0],
    [[a + 500, 100000, 0], { ...station, position: { ...station.position, heightM: 1000 } }, 0],
  ];
  for (const [positionM, site, expected] of cases) {
    const { mission, snapshot } = fixture([["A", positionM]], [site]);
    assert.equal(buildNetwork(mission, snapshot, options).length, expected);
  }
});

test("ground zenith at geodetic 45 degrees uses the ellipsoid normal rather than a radial vector", () => {
  const site: GroundAsset = { ...station, position: { ...station.position, latitudeRad: Math.PI / 4, minimumElevationRad: Math.PI / 2 } };
  const { mission, snapshot } = fixture([["A", [4517590.878848932 + 1000 / Math.SQRT2, 0, 4487348.408865919 + 1000 / Math.SQRT2]]], [site]);
  const edges = buildNetwork(mission, snapshot, options);
  assert.equal(edges.length, 1);
  near(edges[0]!.rangeM, 1000, 1e-8);
});

test("empty and singleton scenes work; coincident exterior satellites are a zero-range link", () => {
  for (const positions of [[], [["A", [a + 1000, 0, 0]]]] as const) {
    const { mission, snapshot } = fixture(positions, [station]);
    assert.equal(buildNetwork(mission, snapshot, options).filter(({ kind }) => kind === "space").length, 0);
  }
  const { mission, snapshot } = fixture([["A", [a + 1000, 0, 0]], ["B", [a + 1000, 0, 0]]]);
  assert.deepEqual(buildNetwork(mission, snapshot, { ...options, processingDelayS: 0 }), [edge("A", "B", 0, 0)]);
  const coincidentGround = fixture([["A", [a, 0, 0]]], [station]);
  assert.throws(() => buildNetwork(coincidentGround.mission, coincidentGround.snapshot, options), /coincident|range/i);
});

test("network options reject nonfinite, nonpositive, fractional, or out-of-bound values", () => {
  const { mission, snapshot } = fixture([]);
  for (const invalid of [0, -1, NaN, Infinity, -Infinity]) {
    assert.throws(() => buildNetwork(mission, snapshot, { ...options, maxRangeM: invalid }), RangeError);
  }
  for (const invalid of [0, -1, 1.1, 65, NaN, Infinity, -Infinity]) {
    assert.throws(() => buildNetwork(mission, snapshot, { ...options, maxLinksPerSatellite: invalid }), RangeError);
  }
  for (const invalid of [-1, NaN, Infinity, -Infinity]) {
    assert.throws(() => buildNetwork(mission, snapshot, { ...options, processingDelayS: invalid }), RangeError);
  }
  assert.deepEqual(buildNetwork(mission, snapshot, { maxRangeM: 1, maxLinksPerSatellite: 64, processingDelayS: 0 }), []);
});

test("network requires exact snapshot asset IDs, unique globally disjoint IDs, and no missing or extra assets", () => {
  const { mission, snapshot } = fixture([["A", [a + 1000, 0, 0]], ["B", [a + 2000, 0, 0]]], [station]);
  const first = snapshot.satellites[0]!;
  const second = snapshot.satellites[1]!;
  for (const satellites of [[first], [first, first], [first, { ...second, id: "unknown" }], [first, { ...second, id: "site" }], [first, second, { ...first, id: "C" }]]) {
    assert.throws(() => buildNetwork(mission, { ...snapshot, satellites }, options), /id|snapshot|asset/i);
  }
  for (const stations of [[], [snapshot.stations[0]!, snapshot.stations[0]!], [{ ...snapshot.stations[0]!, id: "unknown" }]]) {
    assert.throws(() => buildNetwork(mission, { ...snapshot, stations }, options), /id|snapshot|asset/i);
  }
  assert.throws(() => buildNetwork({ ...mission, satellites: [mission.satellites[0]!, mission.satellites[0]!] }, snapshot, options), /id/i);
  assert.throws(() => buildNetwork({ ...mission, stations: [{ ...station, id: "A" }] }, snapshot, options), /id/i);
  assert.throws(() => buildNetwork({ ...mission, stations: [{ ...station, id: " " }] }, snapshot, options), /id/i);
});

test("network requires one finite snapshot time shared by both state frames, not equality with mission epoch", () => {
  const { mission, snapshot } = fixture([["A", [a + 1000, 0, 0]]]);
  assert.notEqual(mission.epochUnixS, snapshot.timeUnixS);
  assert.deepEqual(buildNetwork(mission, snapshot, options), []);
  for (const time of [snapshot.timeUnixS + 1, NaN, Infinity, -Infinity]) {
    assert.throws(() => buildNetwork(mission, { ...snapshot, timeUnixS: time }, options), /time|finite/i);
  }
  for (const frame of ["eci", "ecef"] as const) {
    for (const invalidTime of [timeUnixS + 1, NaN, Infinity]) {
      const satellite = snapshot.satellites[0]!;
      assert.throws(() => buildNetwork(mission, { ...snapshot, satellites: [{ ...satellite, [frame]: { ...satellite[frame], timeUnixS: invalidTime } }] }, options), /time|finite/i);
    }
  }
});

test("network validates runtime state frames, coordinates, station mapping positions, and finite earth angle", () => {
  const { mission, snapshot } = fixture([["A", [a + 1000, 0, 0]]], [station]);
  const satellite = snapshot.satellites[0]!;
  for (const frame of ["eci", "ecef"] as const) {
    for (const field of ["positionM", "velocityMps"] as const) {
      const satellites = [{ ...satellite, [frame]: { ...satellite[frame], [field]: [NaN, 0, 0] } }];
      assert.throws(() => buildNetwork(mission, { ...snapshot, satellites }, options), RangeError);
    }
    const satellites = [{ ...satellite, [frame]: { ...satellite[frame], frame: "ENU" } }];
    assert.throws(() => buildNetwork(mission, { ...snapshot, satellites } as unknown as MissionSnapshot, options), /frame/i);
  }
  assert.throws(() => buildNetwork(mission, { ...snapshot, earthAngleRad: NaN }, options), RangeError);
  for (const key of ["ecefPositionM", "eciPositionM"] as const) {
    assert.throws(() => buildNetwork(mission, { ...snapshot, stations: [{ ...snapshot.stations[0]!, [key]: [NaN, 0, 0] }] }, options), RangeError);
  }
  assert.throws(() => buildNetwork(mission, { ...snapshot, stations: [{ ...snapshot.stations[0]!, ecefPositionM: [a + 1, 0, 0] }] }, options), /station|position|snapshot/i);
});

test("Dijkstra minimizes total delay rather than range or hop count and traverses undirected edges", () => {
  const edges = [edge("A", "D", 10, 1), edge("A", "B", 1, 1000), edge("B", "C", 1, 2000), edge("C", "D", 1, 3000), edge("X", "Y", 1)];
  assert.deepEqual(routeNetwork(edges, "A", "D"), { nodeIds: ["A", "B", "C", "D"], edgeCount: 3, rangeM: 6000, latencyS: 3 });
  assert.deepEqual(routeNetwork(edges, "D", "A"), { nodeIds: ["D", "C", "B", "A"], edgeCount: 3, rangeM: 6000, latencyS: 3 });
  assert.equal(routeNetwork(edges, "A", "X"), null);
  assert.equal(routeNetwork(edges, "A", "missing"), null);
  assert.equal(routeNetwork([], "A", "B"), null);
});

test("routing includes processing delay on every traversed edge, so the preferred path can change", () => {
  const directPropagation = 8;
  const relayPropagation = 2;
  for (const processing of [0, 10]) {
    const edges = [edge("A", "C", directPropagation + processing), edge("A", "B", relayPropagation + processing), edge("B", "C", relayPropagation + processing)];
    assert.deepEqual(routeNetwork(edges, "A", "C")!.nodeIds, processing === 0 ? ["A", "B", "C"] : ["A", "C"]);
  }
});

test("equal-delay paths prefer fewer edges then lexicographic node paths regardless of input order", () => {
  const edges = [edge("A", "C", 1), edge("C", "D", 1), edge("A", "B", 1), edge("B", "D", 1)];
  const expected = { nodeIds: ["A", "B", "D"], edgeCount: 2, rangeM: 200, latencyS: 2 };
  assert.deepEqual(routeNetwork(edges, "A", "D"), expected);
  assert.deepEqual(routeNetwork([...edges].reverse().map(({ fromId, toId, ...rest }) => ({ ...rest, fromId: toId, toId: fromId })), "A", "D"), expected);
  assert.deepEqual(routeNetwork([...edges, edge("A", "D", 2)], "A", "D")!.nodeIds, ["A", "D"]);
});

test("identity routing works without a registered graph node, and zero-weight edges cannot cause cycles", () => {
  assert.deepEqual(routeNetwork([], "A", "A"), { nodeIds: ["A"], edgeCount: 0, rangeM: 0, latencyS: 0 });
  const edges = [edge("A", "B", 0, 0), edge("B", "C", 0, 0), edge("C", "A", 0, 0), edge("C", "D", 1)];
  assert.deepEqual(routeNetwork(edges, "A", "D"), { nodeIds: ["A", "C", "D"], edgeCount: 2, rangeM: 100, latencyS: 1 });
});

test("routing rejects duplicate undirected edges, self loops, invalid IDs, negative/nonfinite weights, and kinds", () => {
  assert.throws(() => routeNetwork([edge("A", "B", 1), edge("A", "B", 2)], "A", "B"), /duplicate/i);
  assert.throws(() => routeNetwork([edge("A", "B", 1), edge("B", "A", 1)], "A", "B"), /duplicate/i);
  assert.throws(() => routeNetwork([edge("A", "A", 0)], "A", "A"), /self|distinct/i);
  for (const id of ["", " "]) {
    assert.throws(() => routeNetwork([edge(id, "B", 1)], "A", "B"), /id/i);
    assert.throws(() => routeNetwork([], id, "B"), /id/i);
    assert.throws(() => routeNetwork([], "A", id), /id/i);
  }
  for (const invalid of [-1, NaN, Infinity, -Infinity]) {
    for (const key of ["latencyS", "rangeM"] as const) {
      assert.throws(() => routeNetwork([{ ...edge("A", "B", 1), [key]: invalid }], "A", "B"), RangeError);
    }
  }
  assert.throws(() => routeNetwork([{ ...edge("A", "B", 1), kind: "invalid" } as unknown as NetworkEdge], "A", "B"), /kind/i);
  assert.throws(() => routeNetwork([edge("A", "B", NaN)], "A", "A"), RangeError);
});

test("network building and routing neither mutate their inputs nor reuse mutable results", () => {
  const scene = fixture([["A", [a + 1000, 0, 0]], ["B", [a + 1000, 1000, 0]]], [station]);
  const before = structuredClone(scene);
  freezeDeep(scene);
  const frozenOptions = Object.freeze({ ...options });
  const edges = buildNetwork(scene.mission, scene.snapshot, frozenOptions);
  const edgesBefore = structuredClone(edges);
  freezeDeep(edges);
  const result = routeNetwork(edges, "site", "B");
  assert.deepEqual(scene, before);
  assert.deepEqual(edges, edgesBefore);
  assert.deepEqual(buildNetwork(scene.mission, scene.snapshot, frozenOptions), edges);
  assert.notEqual(buildNetwork(scene.mission, scene.snapshot, frozenOptions), edges);
  assert.deepEqual(routeNetwork(edges, "site", "B"), result);
  assert.notEqual(routeNetwork(edges, "site", "B"), result);
});
