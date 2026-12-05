import assert from "node:assert/strict";
import test from "node:test";
import { EARTH_MU_M3_S2, EARTH_ROTATION_RAD_S, ROTATION_REFERENCE_ANGLE_RAD, ROTATION_REFERENCE_UNIX_S, WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { ageOfDataAt, analyzeCoverage, insideRegionPolygon, regionPolygonCirclesPole, type AnalysisProgress, type CoverageOptions, type CoverageResult } from "../../src/core/access/coverage.ts";
import type { Mission, OrbitalElements, Sensor } from "../../src/core/types.ts";

const epoch = ROTATION_REFERENCE_UNIX_S;
const leoRadiusM = 7e6;
const relativeRateRadS = Math.sqrt(EARTH_MU_M3_S2 / leoRadiusM ** 3) - EARTH_ROTATION_RAD_S;
const halfPassS = Math.acos(WGS84_SEMI_MAJOR_AXIS_M / leoRadiusM) / relativeRateRadS;
const options: CoverageOptions = {
  startUnixS: epoch, durationS: 100, stepS: 30,
  latitudeMinRad: 0, latitudeMaxRad: 0.001, longitudeMinRad: 0, longitudeMaxRad: 0.001,
  gridStepRad: 0.002, minimumElevationRad: 0, useSensors: false,
};
const nadir: Sensor = { id: "sensor", name: "Nadir", geometry: { shape: "cone", halfAngleRad: 0.05 }, pointing: { mode: "nadir" } };

function mission(orbit: Partial<OrbitalElements> = {}, sensors: readonly Sensor[] = []): Mission {
  return {
    version: 1, name: "Analytical coverage", epochUnixS: epoch, stations: [], groups: [], movers: [],
    satellites: [{ id: "sat", name: "Satellite", color: "#ffffff", groupId: null, sensors, propagator: "twoBody", orbit: {
      semiMajorAxisM: Math.cbrt(EARTH_MU_M3_S2 / EARTH_ROTATION_RAD_S ** 2), eccentricity: 0,
      inclinationRad: 0, raanRad: ROTATION_REFERENCE_ANGLE_RAD, argumentOfPeriapsisRad: 0,
      meanAnomalyRad: 0, epochUnixS: epoch, ...orbit,
    } }],
  };
}

function run(input = mission(), settings = options): { result: CoverageResult; progress: AnalysisProgress[] } {
  const generator = analyzeCoverage(input, settings);
  const progress: AnalysisProgress[] = [];
  let next = generator.next();
  while (!next.done) {
    progress.push(next.value);
    next = generator.next();
  }
  return { result: next.value, progress };
}

function near(actual: number, expected: number, tolerance = 1e-10): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

function analyticSampledPass(startRelativeS: number, durationS: number, stepS: number) {
  const sampleCount = Math.max(1, Math.ceil(durationS / stepS));
  let accessCount = 0;
  let maxGapS = 0;
  let totalGapS = 0;
  let gapCount = 0;
  let visits = 0;
  let previousCovered = false;
  let lastAccessOffsetS: number | null = null;
  for (let index = 0; index < sampleCount; index += 1) {
    const offsetS = index * stepS;
    const visible = Math.cos(relativeRateRadS * (startRelativeS + offsetS)) >= WGS84_SEMI_MAJOR_AXIS_M / leoRadiusM;
    if (visible) {
      accessCount += 1;
      if (!previousCovered) visits += 1;
      if (lastAccessOffsetS !== null) {
        const gapS = offsetS - lastAccessOffsetS;
        if (gapS > maxGapS) maxGapS = gapS;
        totalGapS += gapS;
        gapCount += 1;
      }
      lastAccessOffsetS = offsetS;
    }
    previousCovered = visible;
  }
  return {
    accessCount,
    coverageFraction: accessCount / sampleCount,
    maxGapS,
    meanTimeToAccessS: gapCount > 0 ? totalGapS / gapCount : maxGapS,
    ageOfDataS: lastAccessOffsetS === null ? null : durationS - lastAccessOffsetS,
    visits,
  };
}

test("geostationary continuous coverage is exactly fraction one with a re-access gap of one step", () => {
  const { result, progress } = run();
  assert.equal(result.cells.length, 1);
  assert.deepEqual(result.cells[0], {
    latitudeRad: 0, longitudeRad: 0, accessCount: 4, coverageFraction: 1,
    maxGapS: 30, meanTimeToAccessS: 30, ageOfDataS: 10, lastAccessUnixS: epoch + 90, visits: 1, accessRunsUnixS: [epoch, epoch + 90],
  });
  assert.equal(result.sampleCount, 4);
  assert.deepEqual(progress, [1, 2, 3, 4].map(completed => ({ completed, total: 4 })));
  assert.deepEqual(result.options, options);
  assert.notEqual(result.options, options);
});

test("far-side and empty-constellation coverage report no accesses and null, not NaN, age", () => {
  const farSide = { ...options, longitudeMinRad: Math.PI - 0.001, longitudeMaxRad: -Math.PI + 0.001 };
  for (const { result } of [run(mission(), farSide), run({ ...mission(), satellites: [] })]) {
    for (const cell of result.cells) {
      assert.equal(cell.accessCount, 0);
      assert.equal(cell.coverageFraction, 0);
      assert.equal(cell.maxGapS, 0);
      assert.equal(cell.meanTimeToAccessS, 0);
      assert.equal(cell.ageOfDataS, null);
      assert.equal(Number.isNaN(cell.ageOfDataS), false);
      assert.equal(cell.lastAccessUnixS, null);
      assert.equal(cell.visits, 0);
    }
  }
});

test("sampled coverage matches the legacy access-tracking model for a partial pass", () => {
  const input = mission({ semiMajorAxisM: leoRadiusM, meanAnomalyRad: relativeRateRadS * (halfPassS - 50) });
  const cell = run(input, { ...options, stepS: 60 }).result.cells[0]!;
  assert.deepEqual({
    accessCount: cell.accessCount, coverageFraction: cell.coverageFraction, maxGapS: cell.maxGapS,
    meanTimeToAccessS: cell.meanTimeToAccessS, ageOfDataS: cell.ageOfDataS, visits: cell.visits,
  }, analyticSampledPass(halfPassS - 50, options.durationS, 60));
  const heldThroughEnd = mission({ semiMajorAxisM: leoRadiusM, meanAnomalyRad: relativeRateRadS * (halfPassS - 75) });
  const endCell = run(heldThroughEnd, { ...options, stepS: 60 }).result.cells[0]!;
  assert.deepEqual({
    accessCount: endCell.accessCount, coverageFraction: endCell.coverageFraction, maxGapS: endCell.maxGapS,
    meanTimeToAccessS: endCell.meanTimeToAccessS, ageOfDataS: endCell.ageOfDataS, visits: endCell.visits,
  }, analyticSampledPass(halfPassS - 75, options.durationS, 60));
});

test("simple circular pass agrees with independent geometry and a smaller-reference step", () => {
  const input = mission({ semiMajorAxisM: leoRadiusM });
  const settings = { ...options, startUnixS: epoch - 1000, durationS: 2037, stepS: 60 };
  const coarse = run(input, settings).result.cells[0]!;
  assert.deepEqual({
    accessCount: coarse.accessCount, coverageFraction: coarse.coverageFraction, maxGapS: coarse.maxGapS,
    meanTimeToAccessS: coarse.meanTimeToAccessS, ageOfDataS: coarse.ageOfDataS, visits: coarse.visits,
  }, analyticSampledPass(-1000, settings.durationS, settings.stepS));
  const fine = run(input, { ...settings, stepS: 1 }).result.cells[0]!;
  near(fine.coverageFraction, 2 * halfPassS / settings.durationS, 2 / settings.durationS);
  near(coarse.coverageFraction, fine.coverageFraction, 2 * settings.stepS / settings.durationS);
  assert.equal(coarse.visits, 1);
  // A single pass leaves a large trailing age-of-data gap; the re-access gap stays one step.
  assert.ok(coarse.ageOfDataS! > 500);
});

test("multiple satellites form a visibility union rather than double-counting coverage or visits", () => {
  const input = mission();
  const duplicate: Mission = { ...input, satellites: [...input.satellites, { ...input.satellites[0]!, id: "second" }] };
  assert.deepEqual(run(duplicate).result, run(input).result);
});

test("coverage counts separate covered runs across multiple orbital passes", () => {
  const periodS = 2 * Math.PI / relativeRateRadS;
  const settings = { ...options, startUnixS: epoch - 1000, durationS: 2 * periodS + 2000, stepS: 100 };
  const cell = run(mission({ semiMajorAxisM: leoRadiusM }), settings).result.cells[0]!;
  const expected = analyticSampledPass(-1000, settings.durationS, settings.stepS);
  assert.equal(cell.visits, expected.visits);
  assert.equal(cell.accessCount, expected.accessCount);
  near(cell.coverageFraction, expected.coverageFraction);
  near(cell.maxGapS, expected.maxGapS);
  near(cell.meanTimeToAccessS, expected.meanTimeToAccessS);
  near(cell.ageOfDataS!, expected.ageOfDataS!);
});

test("grid uses equal-area lat/lon points with antimeridian wrapping", () => {
  const degrees = Math.PI / 180;
  const wrapped = run(mission(), { ...options, latitudeMinRad: 0, latitudeMaxRad: 0.001, longitudeMinRad: 170 * degrees, longitudeMaxRad: -170 * degrees, gridStepRad: 10 * degrees }).result;
  const positions = wrapped.cells.map(cell => [cell.latitudeRad / degrees, cell.longitudeRad / degrees]);
  assert.deepEqual(positions, [[0, 170], [0, 180], [0, -170]]);
  // Equal-area: a high-latitude band needs fewer longitude points than the equator.
  const equator = run(mission(), { ...options, latitudeMinRad: 0, latitudeMaxRad: 0.001, longitudeMinRad: -Math.PI, longitudeMaxRad: Math.PI, gridStepRad: 30 * degrees }).result;
  const polar = run(mission(), { ...options, latitudeMinRad: 60 * degrees, latitudeMaxRad: 60 * degrees + 0.001, longitudeMinRad: -Math.PI, longitudeMaxRad: Math.PI, gridStepRad: 30 * degrees }).result;
  assert.equal(equator.cells.length, 13);
  assert.equal(polar.cells.length, 7);
  assert.ok(polar.cells.length < equator.cells.length);
});

test("sensor coverage requires a covering payload in the same inertial frame and still applies the elevation mask", () => {
  const withSensors = { ...options, useSensors: true, durationS: 3700, stepS: 600 };
  assert.equal(run(mission(), withSensors).result.cells[0]!.coverageFraction, 0);
  assert.equal(run(mission({}, [nadir]), withSensors).result.cells[0]!.coverageFraction, 1);
  const away: Sensor = { ...nadir, pointing: { mode: "zenith" } };
  assert.equal(run(mission({}, [away]), withSensors).result.cells[0]!.coverageFraction, 0);
  assert.equal(run(mission({}, [away]), { ...withSensors, useSensors: false }).result.cells[0]!.coverageFraction, 1);
  assert.equal(run(mission({}, [away, { ...nadir, id: "second" }]), withSensors).result.cells[0]!.coverageFraction, 1);
  const wide: Sensor = { ...nadir, geometry: { shape: "cone", halfAngleRad: 0.3 } };
  const offAxis = { ...withSensors, longitudeMinRad: 0.2, longitudeMaxRad: 0.201, gridStepRad: 0.01 };
  assert.equal(run(mission({}, [wide]), offAxis).result.cells[0]!.coverageFraction, 1);
  assert.equal(run(mission({}, [wide]), { ...offAxis, minimumElevationRad: Math.PI / 2 }).result.cells[0]!.coverageFraction, 0);
});

test("cached coverage normals use WGS84 geodetic up, not the geocentric radius", () => {
  const radiusM = Math.cbrt(EARTH_MU_M3_S2 / EARTH_ROTATION_RAD_S ** 2);
  const stationX = 4517590.878848932;
  const stationZ = 4487348.408865919;
  const expectedElevation = Math.atan2(radiusM - stationX - stationZ, radiusM - stationX + stationZ);
  const settings = { ...options, latitudeMinRad: Math.PI / 4, latitudeMaxRad: Math.PI / 4 + 0.001, gridStepRad: 0.01 };
  assert.equal(run(mission(), { ...settings, minimumElevationRad: expectedElevation - 1e-5 }).result.cells[0]!.coverageFraction, 1);
  assert.equal(run(mission(), { ...settings, minimumElevationRad: expectedElevation + 1e-5 }).result.cells[0]!.coverageFraction, 0);
});

test("no work quotas: a fine step that exceeds the old sample cap still runs", () => {
  const { result } = run(mission(), { ...options, durationS: 100, stepS: 0.005 });
  assert.equal(result.sampleCount, 20000);
  assert.equal(result.cells[0]!.coverageFraction, 1);
});

test("decimal sampling quotients sample ceil(duration/step) times without a forced endpoint", () => {
  const { result } = run(mission(), { ...options, durationS: 0.07, stepS: 0.01 });
  // 0.07/0.01 is 7.0000...1 in floating point, so eight samples land on 0..0.07.
  assert.equal(result.sampleCount, 8);
  assert.equal(result.cells[0]!.coverageFraction, 1);
  near(result.cells[0]!.maxGapS, 0.01);
  near(result.cells[0]!.ageOfDataS!, 0);
});

test("step larger than the horizon samples once at the start", () => {
  const { result, progress } = run(mission(), { ...options, stepS: 1000 });
  assert.equal(result.sampleCount, 1);
  assert.equal(progress.length, 1);
  assert.equal(result.cells[0]!.coverageFraction, 1);
});

test("invalid coverage settings and missions reject before yielding, with explicit work quotas", () => {
  const reject = (change: Partial<CoverageOptions>, pattern: RegExp = /finite|positive|between|range|step|duration|latitude|longitude|sensor|sample|grid|limit|work|precision|resol|time/i) => {
    assert.throws(() => analyzeCoverage(mission(), { ...options, ...change }).next(), pattern);
  };
  for (const value of [NaN, Infinity, -Infinity]) {
    for (const key of ["startUnixS", "durationS", "stepS", "latitudeMinRad", "latitudeMaxRad", "longitudeMinRad", "longitudeMaxRad", "gridStepRad", "minimumElevationRad"] as const) reject({ [key]: value });
  }
  for (const value of [0, -1]) {
    reject({ durationS: value });
    reject({ stepS: value });
    reject({ gridStepRad: value });
  }
  reject({ latitudeMinRad: 0.2, latitudeMaxRad: 0.1 });
  reject({ latitudeMaxRad: options.latitudeMinRad });
  reject({ latitudeMinRad: -Math.PI });
  reject({ longitudeMinRad: -4 });
  reject({ longitudeMaxRad: 4 });
  reject({ longitudeMaxRad: options.longitudeMinRad });
  reject({ longitudeMinRad: Math.PI, longitudeMaxRad: -Math.PI });
  reject({ minimumElevationRad: -0.01 });
  reject({ minimumElevationRad: Math.PI });
  reject({ useSensors: "yes" as unknown as boolean });
  reject({ startUnixS: 1e18 }, /precision|resol|time/i);
  assert.throws(() => analyzeCoverage(mission({ eccentricity: 1 }), options).next(), RangeError);
});

test("generator can be cancelled, repeats deterministically, and does not mutate inputs or share results", () => {
  const input = mission({}, [nadir]);
  const before = structuredClone(input);
  const settings = Object.freeze({ ...options });
  const generator = analyzeCoverage(input, settings);
  assert.deepEqual(generator.next(), { done: false, value: { completed: 1, total: 4 } });
  assert.equal(generator.return(undefined as unknown as CoverageResult).done, true);
  const first = run(input, settings).result;
  const second = run(input, settings).result;
  assert.deepEqual(second, first);
  assert.notEqual(second.cells, first.cells);
  assert.notEqual(second.cells[0], first.cells[0]);
  assert.deepEqual(input, before);
  assert.deepEqual(settings, options);
});

test("global region with a grid step that does not divide 180° reaches the poles without exceeding them", () => {
  const { result } = run(mission(), { ...options, durationS: 60, stepS: 60, latitudeMinRad: -Math.PI / 2, latitudeMaxRad: Math.PI / 2, longitudeMinRad: -Math.PI, longitudeMaxRad: Math.PI, gridStepRad: 7 * Math.PI / 180 });
  const latitudes = result.cells.map(cell => cell.latitudeRad);
  assert.ok(result.cells.length > 100);
  assert.equal(Math.min(...latitudes), -Math.PI / 2);
  assert.ok(Math.max(...latitudes) <= Math.PI / 2);
  const threeDegree = run(mission(), { ...options, durationS: 60, stepS: 60, latitudeMinRad: -Math.PI / 2, latitudeMaxRad: Math.PI / 2, longitudeMinRad: -Math.PI, longitudeMaxRad: Math.PI, gridStepRad: 3 * Math.PI / 180 });
  assert.ok(threeDegree.result.cells.every(cell => Math.abs(cell.latitudeRad) <= Math.PI / 2));
});

// A sun-synchronous imager with a narrow pushbroom footprint: 26 km along track, so 30 s steps
// (225 km of ground track) step straight over most points.
function imagingMission(sensor: Partial<Sensor> = {}): Mission {
  const deg = Math.PI / 180;
  const imager: Sensor = { id: "imager", name: "Imager", geometry: { shape: "rectangular", alongTrackHalfAngleRad: 1.5 * deg, crossTrackHalfAngleRad: 12 * deg }, pointing: { mode: "nadir" }, ...sensor };
  return {
    ...mission({ semiMajorAxisM: WGS84_SEMI_MAJOR_AXIS_M + 500_000, inclinationRad: 97.4 * deg, raanRad: 0 }, [imager]),
    satellites: [0, 1, 2].map(index => ({ ...mission().satellites[0]!, id: `sat-${index}`, propagator: "j2" as const, sensors: [{ ...imager, id: `imager-${index}` }], orbit: {
      semiMajorAxisM: WGS84_SEMI_MAJOR_AXIS_M + 500_000, eccentricity: 0, inclinationRad: 97.4 * deg, raanRad: index * 60 * deg,
      argumentOfPeriapsisRad: 0, meanAnomalyRad: index * 120 * deg, epochUnixS: epoch,
    } })),
  };
}
const imagingWindow: CoverageOptions = {
  startUnixS: epoch, durationS: 3600, stepS: 30, latitudeMinRad: -1.2, latitudeMaxRad: 1.2,
  longitudeMinRad: -Math.PI, longitudeMaxRad: Math.PI - 1e-6, gridStepRad: 0.06, minimumElevationRad: 0, useSensors: true,
};
const seen = (result: CoverageResult): boolean[] => result.cells.map(cell => cell.accessCount > 0);

test("swept coverage at 30 s steps sees exactly the points 1 s sampling sees, which 30 s point sampling misses", () => {
  const truth = seen(run(imagingMission(), { ...imagingWindow, stepS: 1 }).result);
  const swept = run(imagingMission(), { ...imagingWindow, sweep: true }).result;
  const sampled = seen(run(imagingMission(), imagingWindow).result);
  assert.ok(truth.filter(Boolean).length > 50);
  assert.deepEqual(seen(swept), truth);
  assert.ok(sampled.filter(Boolean).length < truth.filter(Boolean).length / 3);
  // Each sample stands for its step: 120 of them, the last ending at the window's end.
  assert.equal(swept.sampleCount, 120);
});

test("swept coverage applies lighting constraints at the time the footprint crossed each point", () => {
  // Daylight imaging only: the scalar path confirms each crossing with the full sensor test.
  const daylight = imagingMission({ constraints: { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 0, innerCutoutHalfAngleRad: 0, sunElevationMinRad: 0.1 } });
  const truth = seen(run(daylight, { ...imagingWindow, stepS: 1 }).result);
  const swept = seen(run(daylight, { ...imagingWindow, sweep: true }).result);
  const unlit = seen(run(imagingMission(), { ...imagingWindow, sweep: true }).result);
  assert.ok(swept.filter(Boolean).length < unlit.filter(Boolean).length);
  const mismatches = swept.filter((value, index) => value !== truth[index]).length;
  assert.ok(mismatches <= 2, `mismatches ${mismatches}`);
});

test("whole-cell coverage counts a cell when any part of it is seen", () => {
  const points = run(imagingMission(), { ...imagingWindow, sweep: true }).result;
  const cells = run(imagingMission(), { ...imagingWindow, sweep: true, wholeCell: true }).result;
  // Every point seen is in a cell seen, at least as often; and some cells are seen only in part.
  points.cells.forEach((cell, index) => assert.ok(cells.cells[index]!.accessCount >= cell.accessCount));
  assert.ok(cells.cells.filter(cell => cell.accessCount > 0).length > points.cells.filter(cell => cell.accessCount > 0).length);
  // Without sweep the cell margin still applies, at the sample instants.
  const instants = run(imagingMission(), { ...imagingWindow, wholeCell: true }).result;
  const sampled = run(imagingMission(), imagingWindow).result;
  instants.cells.forEach((cell, index) => assert.ok(cell.accessCount >= sampled.cells[index]!.accessCount));
  // Geometric visibility ignores both.
  assert.deepEqual(run(imagingMission(), { ...imagingWindow, useSensors: false, sweep: true, wholeCell: true }).result.cells, run(imagingMission(), { ...imagingWindow, useSensors: false }).result.cells);
  assert.throws(() => run(imagingMission(), { ...imagingWindow, sweep: "yes" as unknown as boolean }), /sweep must be a boolean/);
});

test("live age of data reads the most recent access at or before the time, not the window's last", () => {
  const cell = {
    latitudeRad: 0, longitudeRad: 0, accessCount: 5, coverageFraction: 0.5, maxGapS: 300, meanTimeToAccessS: 300,
    ageOfDataS: 100, lastAccessUnixS: epoch + 500, visits: 2, accessRunsUnixS: [epoch + 100, epoch + 200, epoch + 500, epoch + 500],
  };
  assert.equal(ageOfDataAt(cell, epoch + 50, 50), null);
  assert.equal(ageOfDataAt(cell, epoch + 100, 50), 0);
  assert.equal(ageOfDataAt(cell, epoch + 170, 50), 20);
  assert.equal(ageOfDataAt(cell, epoch + 350, 50), 150);
  assert.equal(ageOfDataAt(cell, epoch + 600, 50), 100);
  assert.equal(ageOfDataAt({ ...cell, accessRunsUnixS: [] }, epoch + 600, 50), null);
});

test("coverage counts only satellites orbiting the grid's body", () => {
  // The Earth satellite that covers the Earth grid point is ignored on a lunar grid.
  assert.ok(run().result.cells.every(cell => cell.accessCount > 0));
  const lunar = run(mission(), { ...options, latitudeMinRad: -Math.PI / 2, latitudeMaxRad: Math.PI / 2, longitudeMinRad: -Math.PI, longitudeMaxRad: Math.PI, gridStepRad: Math.PI / 6, body: "moon" }).result;
  assert.ok(lunar.cells.length > 1);
  assert.ok(lunar.cells.every(cell => cell.accessCount === 0 && cell.ageOfDataS === null));
});

test("a polygon is tested even-odd on the flat latitude/longitude map, edges included", () => {
  const d = Math.PI / 180;
  const triangle = [[-20 * d, -20 * d], [-20 * d, 20 * d], [20 * d, 0]] as const;
  assert.ok(insideRegionPolygon(triangle, 0, 0));
  assert.ok(insideRegionPolygon(triangle, -20 * d, 0), "a point on an edge is inside");
  assert.ok(insideRegionPolygon(triangle, 20 * d, 0), "a vertex is inside");
  assert.ok(!insideRegionPolygon(triangle, 10 * d, 15 * d));
  assert.ok(!insideRegionPolygon(triangle, -30 * d, 0));
  // A concave "U": the notch between the arms is outside.
  const u = [[0, 0], [0, 30 * d], [30 * d, 30 * d], [30 * d, 20 * d], [10 * d, 20 * d], [10 * d, 10 * d], [30 * d, 10 * d], [30 * d, 0]] as const;
  assert.ok(insideRegionPolygon(u, 20 * d, 5 * d));
  assert.ok(insideRegionPolygon(u, 20 * d, 25 * d));
  assert.ok(!insideRegionPolygon(u, 20 * d, 15 * d));
});

test("a polygonal region keeps exactly the bounding-box grid points inside the polygon", () => {
  const d = Math.PI / 180;
  const box = { ...options, latitudeMinRad: -30 * d, latitudeMaxRad: 30 * d, longitudeMinRad: -30 * d, longitudeMaxRad: 30 * d, gridStepRad: 5 * d };
  const triangle = [[-20 * d, -20 * d], [-20 * d, 20 * d], [20 * d, 0]] as const;
  const whole = run(mission(), box).result;
  const clipped = run(mission(), { ...box, polygon: triangle }).result;
  const expected = whole.cells.filter(cell => insideRegionPolygon(triangle, cell.latitudeRad, cell.longitudeRad));
  assert.ok(clipped.cells.length > 0 && clipped.cells.length < whole.cells.length);
  assert.deepEqual(clipped.cells, expected);
  assert.throws(() => run(mission(), { ...box, polygon: triangle.slice(0, 2) }), /at least three/);
  assert.throws(() => run(mission(), { ...box, polygon: [[0, 0], [0, 4], [1, 0]] }), /polygon longitude/);
});

test("a polygon over the ±180° meridian takes each edge the shorter way round", () => {
  const d = Math.PI / 180;
  const pacific = [[-10 * d, 170 * d], [-10 * d, -170 * d], [10 * d, -170 * d], [10 * d, 170 * d]] as const;
  for (const lon of [175, 180, -180, -175]) assert.ok(insideRegionPolygon(pacific, 0, lon * d), `${lon}° is inside`);
  for (const lon of [0, 160, -160, 90]) assert.ok(!insideRegionPolygon(pacific, 0, lon * d), `${lon}° is outside`);
  assert.ok(!regionPolygonCirclesPole(pacific));
  // Three points round a parallel, 120° apart: the shorter edges wind once round the pole.
  const cap = [[60 * d, 0], [60 * d, 120 * d], [60 * d, -120 * d]] as const;
  assert.ok(regionPolygonCirclesPole(cap));
  assert.throws(() => run(mission(), { ...options, latitudeMinRad: 50 * d, latitudeMaxRad: 70 * d, longitudeMinRad: -Math.PI, longitudeMaxRad: Math.PI, gridStepRad: 5 * d, polygon: cap }), /circle a pole/);
});

test("a polygon over the ±180° meridian keeps the grid points inside it on a wrapping box", () => {
  const d = Math.PI / 180;
  const box = { ...options, latitudeMinRad: -10 * d, latitudeMaxRad: 10 * d, longitudeMinRad: 170 * d, longitudeMaxRad: -170 * d, gridStepRad: 2 * d };
  const triangle = [[-10 * d, 170 * d], [-10 * d, -170 * d], [10 * d, 180 * d]] as const;
  const whole = run(mission(), box).result;
  const clipped = run(mission(), { ...box, polygon: triangle }).result;
  assert.deepEqual(clipped.cells, whole.cells.filter(cell => insideRegionPolygon(triangle, cell.latitudeRad, cell.longitudeRad)));
  assert.ok(clipped.cells.length > 0 && clipped.cells.length < whole.cells.length);
  // Points on both sides of the meridian, and none from the long way round.
  assert.ok(clipped.cells.some(cell => cell.longitudeRad > 0) && clipped.cells.some(cell => cell.longitudeRad < 0));
  assert.ok(clipped.cells.every(cell => Math.abs(cell.longitudeRad) >= 170 * d - 1e-9));
  // About half the box: the triangle covers 20° x 20° / 2 of a 20° x 20° box.
  const share = clipped.cells.length / whole.cells.length;
  assert.ok(share > 0.4 && share < 0.65, `share ${share}`);
});
