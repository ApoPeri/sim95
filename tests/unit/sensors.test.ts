import assert from "node:assert/strict";
import test from "node:test";
import { EARTH_ROTATION_RAD_S, WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../../src/core/constants.ts";
import { ecefToEci, eciToEcef, earthRotationAngle } from "../../src/core/frames/frames.ts";
import { ecefToGeodetic, geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { observeGroundStation } from "../../src/core/environment/observation.ts";
import { intersectEarthRay, sensorAzimuthCovered, sensorBasis, sensorCoversTarget, sensorFootprint, validateSensor } from "../../src/core/sensors/sensors.ts";
import type { CartesianState, Sensor, SensorPointing, Vector3 } from "../../src/core/types.ts";
import { add, cross, dot, magnitude, scale, subtract } from "../../src/core/vector.ts";

const a = WGS84_SEMI_MAJOR_AXIS_M;
const b = WGS84_SEMI_MINOR_AXIS_M;
const altitudeM = 500000;
const radiusM = a + altitudeM;
const degrees = Math.PI / 180;

function near(actual: number, expected: number, tolerance = 2e-14): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}, tolerance ${tolerance}`);
}

function vectorNear(actual: Vector3, expected: Vector3, tolerance = 2e-14): void {
  for (const index of [0, 1, 2] as const) near(actual[index], expected[index], tolerance);
}

function state(positionM: Vector3 = [radiusM, 0, 0], velocityMps: Vector3 = [0, 7500, 0]): CartesianState<"ECI"> {
  return { frame: "ECI", timeUnixS: 946728000, positionM, velocityMps };
}

function cone(halfAngleRad = 20 * degrees, pointing: SensorPointing = { mode: "nadir" }): Sensor {
  return { id: "sensor-1", name: "Test sensor", geometry: { shape: "cone", halfAngleRad }, pointing };
}

function rectangle(alongTrackHalfAngleRad = 20 * degrees, crossTrackHalfAngleRad = 5 * degrees, pointing: SensorPointing = { mode: "nadir" }): Sensor {
  return { ...cone(), geometry: { shape: "rectangular", alongTrackHalfAngleRad, crossTrackHalfAngleRad }, pointing };
}

function blade(halfAngleRad = 30 * degrees, bladeAngleRad = 120 * degrees, cutoutHalfAngleRad = 10 * degrees, pointing: SensorPointing = { mode: "nadir" }): Sensor {
  return { ...cone(), geometry: { shape: "axeBlade", halfAngleRad, bladeAngleRad, cutoutHalfAngleRad }, pointing };
}

function sweep(rateRadS = 0.02, radiusRad = 5 * degrees, direction: "cw" | "ccw" = "cw", phaseRad = 0, referenceUnixS = 946728000): Sensor {
  return { ...cone(), pointing: { mode: "circularSweep", referenceUnixS, rateRadS, radiusRad, direction, phaseRad } };
}

function raster(azimuthStepRad = 2 * degrees, elevationStepRad = 1 * degrees, azimuthCount = 5, elevationCount = 3, dwellS = 0.8, referenceUnixS = 946728000): Sensor {
  return { ...cone(), pointing: { mode: "rasterSpace", referenceUnixS, azimuthStepRad, elevationStepRad, azimuthCount, elevationCount, dwellS } };
}

function atTime(timeUnixS: number): CartesianState<"ECI"> {
  return { ...state(), timeUnixS };
}

function localTarget(alongRad: number, crossRad: number): Vector3 {
  return [radiusM - 10000, 10000 * Math.tan(alongRad), -10000 * Math.tan(crossRad)];
}

function surfaceRadius(point: Vector3): number {
  return Math.hypot(point[0] / a, point[1] / a, point[2] / b);
}

function assertBasis(basis: ReturnType<typeof sensorBasis>): void {
  near(magnitude(basis.x), 1);
  near(magnitude(basis.y), 1);
  near(magnitude(basis.z), 1);
  near(dot(basis.x, basis.y), 0);
  near(dot(basis.y, basis.z), 0);
  near(dot(basis.z, basis.x), 0);
  vectorNear(cross(basis.x, basis.y), basis.z);
}

test("sensor validation accepts the three shapes and every pointing mode including custom endpoints", () => {
  for (const pointing of [{ mode: "nadir" }, { mode: "zenith" }, { mode: "velocity" }, { mode: "custom", offNadirRad: 0, azimuthRad: -100 }, { mode: "custom", offNadirRad: Math.PI, azimuthRad: 100 }] as const) {
    assert.equal(validateSensor(cone(0.1, pointing)), undefined);
    assert.equal(validateSensor(rectangle(0.1, 0.2, pointing)), undefined);
    assert.equal(validateSensor(blade(0.1, 120 * degrees, 0.05, pointing)), undefined);
  }
  assert.equal(validateSensor(sweep()), undefined);
  assert.equal(validateSensor(raster()), undefined);
  validateSensor({ ...cone(), id: "i".repeat(128), name: "n".repeat(120) });
});

test("sensor validation rejects malformed shapes, modes, labels, and missing objects", () => {
  for (const invalid of [null, undefined, [], {}, { ...cone(), geometry: null }, { ...cone(), geometry: { shape: "circle" } }, { ...cone(), pointing: null }, { ...cone(), pointing: { mode: "horizonScan" } }]) {
    assert.throws(() => validateSensor(invalid as unknown as Sensor), RangeError);
  }
  for (const id of ["", "   ", "i".repeat(129), null, 4]) assert.throws(() => validateSensor({ ...cone(), id } as unknown as Sensor), RangeError);
  for (const name of ["", "\t ", "n".repeat(121), null, 4]) assert.throws(() => validateSensor({ ...cone(), name } as unknown as Sensor), RangeError);
});

test("a sensor may see as little as you like, or nearly a hemisphere", () => {
  for (const angle of [1e-7, 1e-4, 1.57]) {
    validateSensor(cone(angle));
    validateSensor(rectangle(angle, 0.2));
  }
});

test("sensor half angles are strictly between zero and pi/2 and custom angles are finite and bounded", () => {
  for (const angle of [0, -0.1, Math.PI / 2, Math.PI, NaN, Infinity, -Infinity]) {
    assert.throws(() => validateSensor(cone(angle)), RangeError);
    assert.throws(() => validateSensor(rectangle(angle, 0.2)), RangeError);
    assert.throws(() => validateSensor(rectangle(0.2, angle)), RangeError);
  }
  for (const offNadirRad of [-1e-9, Math.PI + 1e-9, NaN, Infinity]) {
    assert.throws(() => validateSensor(cone(0.1, { mode: "custom", offNadirRad, azimuthRad: 0 })), RangeError);
  }
  for (const azimuthRad of [NaN, Infinity, -Infinity]) {
    assert.throws(() => validateSensor(cone(0.1, { mode: "custom", offNadirRad: 0, azimuthRad })), RangeError);
  }
});

test("default LVLH axes are along inertial horizontal velocity, opposite orbit normal, and geocentric nadir", () => {
  const actual = sensorBasis(cone(), state());
  vectorNear(actual.x, [0, 1, 0]);
  vectorNear(actual.y, [0, 0, -1]);
  vectorNear(actual.z, [-1, 0, 0]);
  assertBasis(actual);
  vectorNear(sensorBasis(cone(), state([0, 0, radiusM], [0, 7500, 0])).y, [1, 0, 0]);
});

test("elliptical radial velocity does not tilt the default local horizontal X axis", () => {
  const circular = sensorBasis(cone(), state());
  const elliptical = sensorBasis(cone(), state([radiusM, 0, 0], [2000, 7500, 0]));
  vectorNear(elliptical.x, circular.x);
  vectorNear(elliptical.y, circular.y);
  vectorNear(elliptical.z, circular.z);
  const inclined = sensorBasis(cone(), state([radiusM / Math.SQRT2, 0, radiusM / Math.SQRT2], [2000 / Math.SQRT2, 7500, 2000 / Math.SQRT2]));
  vectorNear(inclined.x, [0, 1, 0]);
  vectorNear(inclined.y, [1 / Math.SQRT2, 0, -1 / Math.SQRT2]);
  vectorNear(inclined.z, [-1 / Math.SQRT2, 0, -1 / Math.SQRT2]);
  assertBasis(inclined);
});

test("oblique radial states reject unresolved angular momentum instead of inventing a horizontal axis", () => {
  for (let index = 0; index < 16; index += 1) {
    const position: Vector3 = [radiusM * Math.cos(index * 0.17), radiusM * Math.sin(index * 0.17), radiusM / 3];
    assert.throws(() => sensorBasis(cone(), state(position, scale(position, 0.001))), /angular momentum/i);
  }
});

test("custom cardinal azimuth tilts from X toward Y with minimal-rotation rectangular orientation", () => {
  const tilt = Math.PI / 6;
  const sine = Math.sin(tilt);
  const cosine = Math.cos(tilt);
  const cases: readonly (readonly [number, Vector3, Vector3, Vector3])[] = [
    [0, [sine, cosine, 0], [0, 0, -1], [-cosine, sine, 0]],
    [Math.PI / 2, [0, 1, 0], [sine, 0, -cosine], [-cosine, 0, -sine]],
    [Math.PI, [-sine, cosine, 0], [0, 0, -1], [-cosine, -sine, 0]],
    [3 * Math.PI / 2, [0, 1, 0], [-sine, 0, -cosine], [-cosine, 0, sine]],
  ];
  for (const [azimuthRad, x, y, z] of cases) {
    const actual = sensorBasis(rectangle(0.2, 0.1, { mode: "custom", offNadirRad: tilt, azimuthRad }), state());
    vectorNear(actual.x, x);
    vectorNear(actual.y, y);
    vectorNear(actual.z, z);
    assertBasis(actual);
  }
});

test("zero custom tilt preserves LVLH roll and antipodal pointing has deterministic orientation", () => {
  const actual = sensorBasis(cone(0.2, { mode: "custom", offNadirRad: 0, azimuthRad: 1.2 }), state());
  vectorNear(actual.x, [0, 1, 0]);
  vectorNear(actual.y, [0, 0, -1]);
  const zenith = sensorBasis(cone(0.2, { mode: "zenith" }), state());
  vectorNear(zenith.x, [0, -1, 0]);
  vectorNear(zenith.y, [0, 0, -1]);
  vectorNear(zenith.z, [1, 0, 0]);
  const customZenith = sensorBasis(cone(0.2, { mode: "custom", offNadirRad: Math.PI, azimuthRad: Math.PI / 2 }), state());
  vectorNear(customZenith.x, [0, 1, 0]);
  vectorNear(customZenith.y, [0, 0, 1]);
  vectorNear(customZenith.z, [1, 0, 0]);
  assertBasis(zenith);
  assertBasis(customZenith);
});

test("velocity pointing follows full inertial velocity, not the rotating ECEF derivative", () => {
  const input = state([radiusM, 0, 0], [2000, 7500, 1000]);
  const actual = sensorBasis(cone(0.001, { mode: "velocity" }), input);
  vectorNear(actual.z, scale([2000, 7500, 1000], 1 / Math.sqrt(2000 ** 2 + 7500 ** 2 + 1000 ** 2)));
  assertBasis(actual);
  const rotatingVelocity = eciToEcef(input).velocityMps;
  const angle = earthRotationAngle(input.timeUnixS);
  const rotatingDirectionEci: Vector3 = [Math.cos(angle) * rotatingVelocity[0] - Math.sin(angle) * rotatingVelocity[1], Math.sin(angle) * rotatingVelocity[0] + Math.cos(angle) * rotatingVelocity[1], rotatingVelocity[2]];
  vectorNear(rotatingDirectionEci, [2000, 7500 - EARTH_ROTATION_RAD_S * radiusM, 1000], 2e-12);
  assert.ok(magnitude(cross(actual.z, scale(rotatingDirectionEci, 1 / magnitude(rotatingDirectionEci)))) > 0.01);
  assert.equal(sensorCoversTarget(cone(0.001, { mode: "velocity" }), input, add(input.positionM, scale(input.velocityMps, 10))), true);
  assert.equal(sensorCoversTarget(cone(0.001, { mode: "velocity" }), input, add(input.positionM, scale(rotatingDirectionEci, 10))), false);
});

test("all pointing modes keep a right-handed orthonormal basis for oblique eccentric states", () => {
  for (let index = 0; index < 32; index += 1) {
    const input = state([radiusM, 120000 * index, -320000], [-1200, 7200, index * 150]);
    for (const pointing of [{ mode: "nadir" }, { mode: "zenith" }, { mode: "velocity" }, { mode: "custom", offNadirRad: Math.PI * index / 31, azimuthRad: index * 0.79 }] as const) {
      assertBasis(sensorBasis(cone(0.2, pointing), input));
    }
  }
});

test("nadir cone covers overhead ground but not outside-angle or Earth-blocked targets", () => {
  assert.equal(sensorCoversTarget(cone(), state(), [a, 0, 0]), true);
  assert.equal(sensorCoversTarget(cone(), state(), geodeticToEcef({ latitudeRad: 0, longitudeRad: 3 * degrees, heightM: 0 })), false);
  assert.equal(sensorCoversTarget(cone(), state(), [-a, 0, 0]), false);
  assert.equal(sensorCoversTarget(cone(), state(), [0, 0, 0]), false);
  assert.equal(sensorCoversTarget(cone(), state(), [radiusM + 1000, 0, 0]), false);
  assert.equal(sensorCoversTarget(cone(), state(), [radiusM, 1000, 0]), false);
  assert.equal(sensorCoversTarget(cone(), state(), state().positionM), false);
});

test("cone angular inclusion includes its boundary but rejects just beyond it", () => {
  assert.equal(sensorCoversTarget(cone(20 * degrees), state(), localTarget(20 * degrees, 0)), true);
  assert.equal(sensorCoversTarget(cone(20 * degrees), state(), localTarget((20 + 1e-6) * degrees, 0)), false);
  assert.equal(sensorCoversTarget(cone(20 * degrees), state(), localTarget(0, -20 * degrees)), true);
  assert.equal(sensorCoversTarget(cone(20 * degrees), state(), localTarget(15 * degrees, 15 * degrees)), false);
});

test("rectangular coverage applies independently known along-X and cross-Y angular limits", () => {
  const sensor = rectangle();
  for (const sign of [-1, 1]) {
    assert.equal(sensorCoversTarget(sensor, state(), localTarget(sign * 19 * degrees, 0)), true);
    assert.equal(sensorCoversTarget(sensor, state(), localTarget(sign * 21 * degrees, 0)), false);
    assert.equal(sensorCoversTarget(sensor, state(), localTarget(0, sign * 4 * degrees)), true);
    assert.equal(sensorCoversTarget(sensor, state(), localTarget(0, sign * 6 * degrees)), false);
    assert.equal(sensorCoversTarget(sensor, state(), localTarget(sign * 20 * degrees, -sign * 5 * degrees)), true);
    assert.equal(sensorCoversTarget(sensor, state(), localTarget(sign * (20 + 1e-6) * degrees, 0)), false);
    assert.equal(sensorCoversTarget(sensor, state(), localTarget(0, sign * (5 + 1e-6) * degrees)), false);
  }
  assert.equal(sensorCoversTarget(sensor, state(), [-a, 0, 0]), false);
  assert.equal(sensorCoversTarget(sensor, state(), [radiusM + 1000, 0, 0]), false);
});

test("axe-blade coverage fills its two lobes but not the central cutout or the gap between them", () => {
  const sensor = blade();
  for (const sign of [-1, 1]) {
    // Cross-track is the centre of a lobe: covered from the cutout out to the half angle.
    assert.equal(sensorCoversTarget(sensor, state(), localTarget(0, sign * 29 * degrees)), true);
    assert.equal(sensorCoversTarget(sensor, state(), localTarget(0, sign * 11 * degrees)), true);
    assert.equal(sensorCoversTarget(sensor, state(), localTarget(0, sign * 31 * degrees)), false);
    // The central cutout is a hole in both lobes.
    assert.equal(sensorCoversTarget(sensor, state(), localTarget(0, sign * 9 * degrees)), false);
    // Along-track lies in the gap between the lobes, which sees nothing at any range.
    assert.equal(sensorCoversTarget(sensor, state(), localTarget(sign * 9 * degrees, 0)), false);
    assert.equal(sensorCoversTarget(sensor, state(), localTarget(sign * 25 * degrees, 0)), false);
  }
  assert.equal(sensorCoversTarget(sensor, state(), localTarget(20 * degrees, 20 * degrees)), true);
  assert.equal(sensorCoversTarget(sensor, state(), localTarget(38 * degrees, 10 * degrees)), false);
  assert.equal(sensorCoversTarget(sensor, state(), [-a, 0, 0]), false);
  assert.equal(sensorCoversTarget(sensor, state(), [radiusM + 1000, 0, 0]), false);
});

test("axe-blade footprint draws each lobe as its own loop around the central cutout", () => {
  const points = sensorFootprint(blade(), state(), 64);
  assert.equal(points.length, 64);
  // Two loops of 31 points, each closed by the caller, separated by a null.
  assert.equal(points[31], null);
  assert.equal(points[63], null);
  for (const [index, point] of points.entries()) {
    if (index === 31 || index === 63) continue;
    assert.notEqual(point, null);
    near(surfaceRadius(point!), 1, 5e-15);
  }
  const offNadir = (index: number): number => {
    const ray = subtract(points[index]!, state().positionM);
    return Math.atan2(Math.hypot(ray[1], ray[2]), -ray[0]);
  };
  // Each loop starts on the outer arc and passes along the cutout arc halfway round.
  near(offNadir(0), 30 * degrees, 2e-13);
  near(offNadir(16), 10 * degrees, 2e-13);
  near(offNadir(32), 30 * degrees, 2e-13);
  near(offNadir(48), 10 * degrees, 2e-13);
  // The lobes sit on opposite sides of the boresight.
  const crossTrack = (index: number): number => subtract(points[index]!, state().positionM)[2]!;
  assert.ok(crossTrack(0) * crossTrack(32) < 0);
});

test("a SAR near-range cutout draws a second loop around the hole, matching coverage", () => {
  const sensor: Sensor = { ...cone(30 * degrees), constraints: { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 0, innerCutoutHalfAngleRad: 12 * degrees } };
  const points = sensorFootprint(sensor, state(), 64);
  assert.equal(points.length, 64);
  assert.equal(points[31], null);
  assert.equal(points[63], null);
  const offNadir = (index: number): number => {
    const ray = subtract(points[index]!, state().positionM);
    return Math.atan2(Math.hypot(ray[1], ray[2]), -ray[0]);
  };
  for (let index = 0; index < 31; index += 1) near(offNadir(index), 30 * degrees, 2e-13);
  for (let index = 32; index < 63; index += 1) near(offNadir(index), 12 * degrees, 2e-13);
  // The drawn hole is exactly the region coverage rejects.
  assert.equal(sensorCoversTarget(sensor, state(), localTarget(0, 11 * degrees)), false);
  assert.equal(sensorCoversTarget(sensor, state(), localTarget(0, 13 * degrees)), true);
});

test("a cutout wider than an axe blade's own widens the drawn hole in both lobes", () => {
  const sensor: Sensor = { ...blade(), constraints: { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 0, innerCutoutHalfAngleRad: 15 * degrees } };
  const points = sensorFootprint(sensor, state(), 64);
  const offNadir = (index: number): number => {
    const ray = subtract(points[index]!, state().positionM);
    return Math.atan2(Math.hypot(ray[1], ray[2]), -ray[0]);
  };
  near(offNadir(16), 15 * degrees, 2e-13);
  near(offNadir(48), 15 * degrees, 2e-13);
});

test("only an axe blade leaves azimuths uncovered, and only between its lobes", () => {
  // 120-degree lobes centred cross-track: covered within 60 degrees of +/-90 azimuth.
  const sensor = blade();
  const covered = (azimuthDeg: number): boolean => sensorAzimuthCovered(sensor.geometry, azimuthDeg / 360);
  for (const azimuthDeg of [90, 45, 135, 270, 225, 315]) assert.equal(covered(azimuthDeg), true, `${azimuthDeg} deg`);
  for (const azimuthDeg of [0, 15, 180, 195, 345]) assert.equal(covered(azimuthDeg), false, `${azimuthDeg} deg`);
  // The gap begins half a blade width from the lobe centre; the edge itself is a knife edge
  // left to floating point, so this checks either side of it.
  assert.equal(covered(90 - 59), true);
  assert.equal(covered(90 - 61), false);
  // A cone or rectangle covers every azimuth, cutout or not.
  for (const other of [cone(), rectangle()]) {
    for (let index = 0; index < 16; index += 1) assert.equal(sensorAzimuthCovered(other.geometry, index / 16), true);
  }
});

test("axe-blade validation bounds blade width and keeps the cutout inside the lobe reach", () => {
  assert.equal(validateSensor(blade()), undefined);
  assert.equal(validateSensor(blade(30 * degrees, Math.PI, 0)), undefined);
  const invalid: readonly unknown[] = [
    { shape: "axeBlade", halfAngleRad: 0, bladeAngleRad: 120 * degrees, cutoutHalfAngleRad: 10 * degrees },
    { shape: "axeBlade", halfAngleRad: 30 * degrees, bladeAngleRad: 0, cutoutHalfAngleRad: 10 * degrees },
    { shape: "axeBlade", halfAngleRad: 30 * degrees, bladeAngleRad: -1, cutoutHalfAngleRad: 10 * degrees },
    { shape: "axeBlade", halfAngleRad: 30 * degrees, bladeAngleRad: Math.PI + 1e-9, cutoutHalfAngleRad: 10 * degrees },
    { shape: "axeBlade", halfAngleRad: 30 * degrees, bladeAngleRad: NaN, cutoutHalfAngleRad: 10 * degrees },
    { shape: "axeBlade", halfAngleRad: 30 * degrees, bladeAngleRad: 120 * degrees, cutoutHalfAngleRad: -1e-9 },
    { shape: "axeBlade", halfAngleRad: 30 * degrees, bladeAngleRad: 120 * degrees, cutoutHalfAngleRad: Math.PI / 2 },
    { shape: "axeBlade", halfAngleRad: 30 * degrees, bladeAngleRad: 120 * degrees, cutoutHalfAngleRad: 30 * degrees },
    { shape: "axeBlade", halfAngleRad: 30 * degrees, bladeAngleRad: 120 * degrees, cutoutHalfAngleRad: 35 * degrees },
  ];
  for (const geometry of invalid) {
    assert.throws(() => validateSensor({ ...cone(), geometry } as Sensor), RangeError);
  }
});

test("circular sweep tilts the boresight by the radius at the rotating phase angle", () => {
  const sensor = sweep();
  const radius = 5 * degrees;
  const basis = sensorBasis(sensor, state());
  vectorNear(basis.z, [-Math.cos(radius), 0, Math.sin(radius)]);
  assertBasis(basis);
  const quarter = sensorBasis(sensor, atTime(946728000 + Math.PI / 2 / 0.02));
  vectorNear(quarter.z, [-Math.cos(radius), Math.sin(radius), 0], 1e-9);
  assertBasis(quarter);
  const counter = sensorBasis(sweep(0.02, radius, "ccw"), atTime(946728000 + Math.PI / 2 / 0.02));
  vectorNear(counter.z, [-Math.cos(radius), -Math.sin(radius), 0], 1e-9);
  vectorNear(sensorBasis(sweep(0.02, 0), state()).z, [-1, 0, 0]);
  const phased = sensorBasis(sweep(0.02, radius, "cw", Math.PI / 2), state());
  vectorNear(phased.z, [-Math.cos(radius), Math.sin(radius), 0], 1e-9);
});

test("raster scan steps through the serpentine grid one cell per dwell", () => {
  const sensor = raster();
  const expected = (azimuthDeg: number, elevationDeg: number): Vector3 => {
    const direction: Vector3 = [-1, Math.tan(azimuthDeg * degrees), -Math.tan(elevationDeg * degrees)];
    return scale(direction, 1 / magnitude(direction));
  };
  vectorNear(sensorBasis(sensor, atTime(946728000)).z, expected(-4, -1));
  vectorNear(sensorBasis(sensor, atTime(946728000 + 1.2)).z, expected(-2, -1));
  vectorNear(sensorBasis(sensor, atTime(946728000 + 3.6)).z, expected(4, -1));
  vectorNear(sensorBasis(sensor, atTime(946728000 + 4.4)).z, expected(4, 0));
  vectorNear(sensorBasis(sensor, atTime(946728000 + 5.2)).z, expected(2, 0));
  vectorNear(sensorBasis(sensor, atTime(946728000 + 11.6)).z, expected(4, 1));
  vectorNear(sensorBasis(sensor, atTime(946728000 + 12.4)).z, expected(-4, -1));
  vectorNear(sensorBasis(sensor, atTime(946728000 - 0.4)).z, expected(4, 1));
  assertBasis(sensorBasis(sensor, atTime(946728000 + 6.0)));
});

test("sweep and raster pointing validate rates, counts, dwell, and grid reach", () => {
  const badSweep: readonly unknown[] = [
    { mode: "circularSweep", referenceUnixS: NaN, rateRadS: 0.02, radiusRad: 0.1, direction: "cw", phaseRad: 0 },
    { mode: "circularSweep", referenceUnixS: 0, rateRadS: -1, radiusRad: 0.1, direction: "cw", phaseRad: 0 },
    { mode: "circularSweep", referenceUnixS: 0, rateRadS: 0.02, radiusRad: Math.PI / 2 + 1e-9, direction: "cw", phaseRad: 0 },
    { mode: "circularSweep", referenceUnixS: 0, rateRadS: 0.02, radiusRad: 0.1, direction: "up", phaseRad: 0 },
    { mode: "circularSweep", referenceUnixS: 0, rateRadS: 0.02, radiusRad: 0.1, direction: "cw", phaseRad: NaN },
  ];
  const badRaster: readonly unknown[] = [
    { mode: "rasterSpace", referenceUnixS: NaN, azimuthStepRad: 0.01, elevationStepRad: 0.01, azimuthCount: 5, elevationCount: 3, dwellS: 0.8 },
    { mode: "rasterSpace", referenceUnixS: 0, azimuthStepRad: 0.01, elevationStepRad: 0.01, azimuthCount: 0, elevationCount: 3, dwellS: 0.8 },
    { mode: "rasterSpace", referenceUnixS: 0, azimuthStepRad: 0.01, elevationStepRad: 0.01, azimuthCount: 2.5, elevationCount: 3, dwellS: 0.8 },
    { mode: "rasterSpace", referenceUnixS: 0, azimuthStepRad: 0.01, elevationStepRad: 0.01, azimuthCount: 5, elevationCount: 361, dwellS: 0.8 },
    { mode: "rasterSpace", referenceUnixS: 0, azimuthStepRad: 0.01, elevationStepRad: 0.01, azimuthCount: 5, elevationCount: 3, dwellS: 0 },
    { mode: "rasterSpace", referenceUnixS: 0, azimuthStepRad: NaN, elevationStepRad: 0.01, azimuthCount: 5, elevationCount: 3, dwellS: 0.8 },
    { mode: "rasterSpace", referenceUnixS: 0, azimuthStepRad: Math.PI / 4, elevationStepRad: 0.01, azimuthCount: 5, elevationCount: 3, dwellS: 0.8 },
    { mode: "rasterSpace", referenceUnixS: 0, azimuthStepRad: 0.01, elevationStepRad: Math.PI / 2, azimuthCount: 5, elevationCount: 3, dwellS: 0.8 },
  ];
  for (const pointing of [...badSweep, ...badRaster]) {
    assert.throws(() => validateSensor({ ...cone(), pointing } as Sensor), RangeError);
  }
});

test("a tilted rectangle retains along/cross orientation instead of rebuilding arbitrary roll", () => {
  const sensor = rectangle(20 * degrees, 5 * degrees, { mode: "custom", offNadirRad: Math.PI / 2, azimuthRad: 0 });
  const target = (alongRad: number, crossRad: number): Vector3 => [radiusM + 10000 * Math.tan(alongRad), 10000, -10000 * Math.tan(crossRad)];
  assert.equal(sensorCoversTarget(sensor, state(), target(19 * degrees, 4 * degrees)), true);
  assert.equal(sensorCoversTarget(sensor, state(), target(21 * degrees, 0)), false);
  assert.equal(sensorCoversTarget(sensor, state(), target(0, 6 * degrees)), false);
});

test("sensor ellipsoid LOS is invariant under fixed-pole ECI Z rotation", () => {
  for (const angle of [0, 0.71, 2.9]) {
    const rotate = (point: Vector3): Vector3 => [Math.cos(angle) * point[0] - Math.sin(angle) * point[1], Math.sin(angle) * point[0] + Math.cos(angle) * point[1], point[2]];
    const input = state(rotate([0, 0, b + altitudeM]), rotate([7500, 0, 0]));
    assert.equal(sensorCoversTarget(cone(), input, [0, 0, b]), true);
    assert.equal(sensorCoversTarget(cone(), input, [0, 0, -b]), false);
    assert.equal(sensorCoversTarget(cone(), state(rotate([radiusM, 0, 0]), rotate([0, 7500, 0])), rotate([a, 0, 0])), true);
  }
});

test("Earth ray intersections select the near forward surface at equator and both poles", () => {
  const cases: readonly (readonly [Vector3, Vector3, Vector3])[] = [
    [[a + 1000, 0, 0], [-2, 0, 0], [a, 0, 0]],
    [[-a - 1000, 0, 0], [2, 0, 0], [-a, 0, 0]],
    [[0, a + 1000, 0], [0, -2, 0], [0, a, 0]],
    [[0, 0, b + 1000], [0, 0, -2], [0, 0, b]],
    [[0, 0, -b - 1000], [0, 0, 2], [0, 0, -b]],
  ];
  for (const [origin, direction, expected] of cases) {
    const actual = intersectEarthRay(origin, direction);
    assert.notEqual(actual, null);
    vectorNear(actual!, expected, 2e-8);
  }
});

test("Earth rays starting inside use the forward exit and surface contact permits distance zero", () => {
  vectorNear(intersectEarthRay([0, 0, 0], [0, 0, -1])!, [0, 0, -b], 2e-8);
  vectorNear(intersectEarthRay([a - 100, 0, 0], [1, 0, 0])!, [a, 0, 0], 2e-8);
  vectorNear(intersectEarthRay([a - 100, 0, 0], [-1, 0, 0])!, [-a, 0, 0], 2e-8);
  for (const direction of [[1, 0, 0], [-1, 0, 0], [0, 1, 0]] as const) vectorNear(intersectEarthRay([a, 0, 0], direction)!, [a, 0, 0], 2e-8);
});

test("oblique ellipsoid surface origins return contact in both inward and outward directions", () => {
  for (let index = 0; index < 32; index += 1) {
    const longitude = index * 0.31;
    const latitude = index * 0.17;
    const origin: Vector3 = [a * Math.cos(latitude) * Math.cos(longitude), a * Math.cos(latitude) * Math.sin(longitude), b * Math.sin(latitude)];
    for (const direction of [origin, scale(origin, -1), [-Math.sin(longitude), Math.cos(longitude), 0] as const]) {
      const hit = intersectEarthRay(origin, direction);
      assert.notEqual(hit, null);
      vectorNear(hit!, origin, 2e-8);
    }
  }
});

test("independent oblique equatorial quadratic roots choose the near entry or forward interior exit", () => {
  const entryDistance = a * (4 - Math.sqrt(2.92)) / 2.18;
  vectorNear(intersectEarthRay([2 * a, 0, 0], [-1, 0.3, 0])!, [2 * a - entryDistance, 0.3 * entryDistance, 0], 2e-8);
  const exitDistance = a * (Math.sqrt(7) - 1) / 4;
  vectorNear(intersectEarthRay([a / 2, 0, 0], [1, 1, 0])!, [a / 2 + exitDistance, exitDistance, 0], 2e-8);
});

test("Earth rays reject misses and intersections behind the origin without inflating the ellipsoid", () => {
  assert.equal(intersectEarthRay([a + 1000, 0, 0], [1, 0, 0]), null);
  assert.equal(intersectEarthRay([0, 0, b + 1000], [0, 0, 1]), null);
  assert.equal(intersectEarthRay([a + 1000, 0, 0], [0, 1, 0]), null);
  assert.equal(intersectEarthRay([a + 1e-6, -1000, 0], [0, 1, 0]), null);
  assert.equal(intersectEarthRay([-1000, 0, b + 1e-6], [1, 0, 0]), null);
  assert.equal(intersectEarthRay([-1000, 0, (a + b) / 2], [1, 0, 0]), null);
  assert.equal(intersectEarthRay([a, 1000, 0], [0, 1, 0]), null);
});

test("analytical equatorial and polar tangent rays touch the actual ellipsoid", () => {
  vectorNear(intersectEarthRay([a, -1000, 0], [0, 1, 0])!, [a, 0, 0], 2e-8);
  vectorNear(intersectEarthRay([-1000, 0, b], [1, 0, 0])!, [0, 0, b], 2e-8);
  const tangentPoint: Vector3 = [a * a / radiusM, a * Math.sqrt(1 - (a / radiusM) ** 2), 0];
  const actual = intersectEarthRay([radiusM, 0, 0], subtract(tangentPoint, [radiusM, 0, 0]));
  assert.notEqual(actual, null);
  vectorNear(actual!, tangentPoint, 1);
  near(surfaceRadius(actual!), 1, 5e-15);
});

test("oblique scaled-sphere tangent references remain stable at orbital distances", () => {
  for (let index = 0; index < 40; index += 1) {
    const longitude = index * 0.31;
    const latitude = index * 0.17;
    const expected: Vector3 = [a * Math.cos(latitude) * Math.cos(longitude), a * Math.cos(latitude) * Math.sin(longitude), b * Math.sin(latitude)];
    const tangent: Vector3 = [-a * Math.sin(longitude), a * Math.cos(longitude), 0];
    const actual = intersectEarthRay(subtract(expected, scale(tangent, 2)), tangent);
    assert.notEqual(actual, null);
    vectorNear(actual!, expected, 1);
    near(surfaceRadius(actual!), 1, 5e-15);
  }
});

test("stable ray roots resolve near surfaces, distant origins, and arbitrary positive direction scales", () => {
  for (const distance of [1e-6, 1, 1e8, 1e12]) {
    for (const directionScale of [1e-300, 1, 1e300, Number.MIN_VALUE, Number.MAX_VALUE]) {
      vectorNear(intersectEarthRay([a + distance, 0, 0], [-directionScale, 0, 0])!, [a, 0, 0], 2e-8);
    }
  }
  const origin: Vector3 = [radiusM, 10000, 20000];
  const expected = geodeticToEcef({ latitudeRad: 0.01, longitudeRad: -0.02, heightM: 0 });
  vectorNear(intersectEarthRay(origin, subtract(expected, origin))!, expected, 2e-8);
});

test("cone footprint samples are on the ellipsoid and independently recover the half angle", () => {
  const points = sensorFootprint(cone(), state());
  assert.equal(points.length, 64);
  for (const point of points) {
    assert.notEqual(point, null);
    near(surfaceRadius(point!), 1, 5e-15);
    const ray = subtract(point!, state().positionM);
    near(Math.atan2(Math.hypot(ray[1], ray[2]), -ray[0]), 20 * degrees, 2e-13);
  }
  assert.ok(points[0]![1] > 0);
  near(points[0]![2], 0, 2e-8);
  assert.ok(points[16]![2] < 0);
  near(points[16]![1], 0, 2e-8);
});

test("rectangle footprint samples all four real edges with along/cross bounds and corners", () => {
  const points = sensorFootprint(rectangle(), state(), 32);
  assert.equal(points.length, 32);
  for (const point of points) {
    assert.notEqual(point, null);
    near(surfaceRadius(point!), 1, 5e-15);
    const ray = subtract(point!, state().positionM);
    const along = Math.abs(Math.atan2(ray[1], -ray[0]));
    const across = Math.abs(Math.atan2(-ray[2], -ray[0]));
    assert.ok(along <= 20 * degrees + 2e-13);
    assert.ok(across <= 5 * degrees + 2e-13);
    assert.ok(Math.abs(along - 20 * degrees) < 2e-13 || Math.abs(across - 5 * degrees) < 2e-13);
  }
  for (const index of [0, 8, 16, 24]) {
    const ray = subtract(points[index]!, state().positionM);
    near(Math.abs(Math.atan2(ray[1], -ray[0])), 20 * degrees, 2e-13);
    near(Math.abs(Math.atan2(ray[2], -ray[0])), 5 * degrees, 2e-13);
  }
});

test("wide nadir footprints bracket missed boundary rays to the limb rather than vanish", () => {
  const expectedEquatorialX = a * a / radiusM;
  const expectedEquatorialY = a * Math.sqrt(1 - (a / radiusM) ** 2);
  for (const sensor of [cone(85 * degrees), rectangle(85 * degrees, 85 * degrees)]) {
    const points = sensorFootprint(sensor, state(), 64);
    assert.equal(points.length, 64);
    for (const point of points) {
      assert.notEqual(point, null);
      near(surfaceRadius(point!), 1, 5e-15);
      const normal: Vector3 = [point![0] / (a * a), point![1] / (a * a), point![2] / (b * b)];
      near(dot(normal, subtract(state().positionM, point!)), 0, 3e-7);
      const ray = subtract(point!, state().positionM);
      assert.ok(Math.atan2(Math.hypot(ray[1], ray[2]), -ray[0]) < 85 * degrees);
    }
  }
  vectorNear(sensorFootprint(cone(85 * degrees), state())[0]!, [expectedEquatorialX, expectedEquatorialY, 0], 2);
});

test("off-nadir footprint preserves explicit gaps when boresight and sampled boundary both miss", () => {
  const sensor = cone(20 * degrees, { mode: "custom", offNadirRad: 80 * degrees, azimuthRad: 0 });
  assert.equal(intersectEarthRay(state().positionM, [-Math.cos(80 * degrees), Math.sin(80 * degrees), 0]), null);
  const points = sensorFootprint(sensor, state(), 64);
  assert.equal(points.length, 64);
  assert.equal(points[0], null);
  assert.notEqual(points[32], null);
  assert.ok(points.some((point) => point === null));
  assert.ok(points.some((point) => point !== null));
  assert.ok(sensorFootprint(cone(20 * degrees, { mode: "zenith" }), state()).every((point) => point === null));
});

test("sensor APIs reject wrong runtime frames, nonfinite states, singular local frames, and invalid sensors", () => {
  const invalidStates = [
    { ...state(), frame: "ECEF" },
    { ...state(), timeUnixS: NaN },
    { ...state(), timeUnixS: Infinity },
    state([Infinity, 0, 0]),
    state([0, 0, 0]),
    state([radiusM, 0, 0], [0, 0, 0]),
    state([radiusM, 0, 0], [7500, 0, 0]),
    state([radiusM, 0, 0], [NaN, 1, 0]),
    state([1, 2] as unknown as Vector3),
    state([radiusM, 0, 0], [1, 2] as unknown as Vector3),
  ] as unknown as readonly CartesianState<"ECI">[];
  for (const input of invalidStates) {
    assert.throws(() => sensorBasis(cone(), input), RangeError);
    assert.throws(() => sensorCoversTarget(cone(), input, [a, 0, 0]), RangeError);
    assert.throws(() => sensorFootprint(cone(), input), RangeError);
  }
  assert.throws(() => sensorBasis(cone(0), state()), RangeError);
  assert.throws(() => sensorCoversTarget(cone(0), state(), [a, 0, 0]), RangeError);
  assert.throws(() => sensorFootprint(cone(0), state()), RangeError);
});

test("ray and coverage inputs reject malformed or nonfinite vectors and zero ray directions", () => {
  for (const invalid of [[NaN, 0, 0], [Infinity, 0, 0], [0, 0, -Infinity], [1, 2], [], null] as unknown as readonly Vector3[]) {
    assert.throws(() => intersectEarthRay(invalid, [1, 0, 0]), RangeError);
    assert.throws(() => intersectEarthRay([a, 0, 0], invalid), RangeError);
    assert.throws(() => sensorCoversTarget(cone(), state(), invalid), RangeError);
  }
  assert.throws(() => intersectEarthRay([a, 0, 0], [0, 0, 0]), RangeError);
  assert.throws(() => intersectEarthRay([1e25, 1e25, 0], [-1, -1, 0]), /precision|resolve|roundoff/i);
});

test("footprint sample counts are bounded integers and do not add an implicit closing point", () => {
  for (const samples of [0, -1, 3, 4.5, NaN, Infinity, 4097]) assert.throws(() => sensorFootprint(cone(), state(), samples), RangeError);
  assert.equal(sensorFootprint(cone(), state(), 4).length, 4);
  assert.equal(sensorFootprint(rectangle(), state(), 15).length, 15);
  assert.notDeepEqual(sensorFootprint(cone(), state(), 4)[0], sensorFootprint(cone(), state(), 4)[3]);
});

test("sensor operations are deterministic and do not mutate frozen inputs or share outputs", () => {
  const sensor = Object.freeze({ ...cone(), geometry: Object.freeze(cone().geometry), pointing: Object.freeze(cone().pointing) });
  const input = Object.freeze(state(Object.freeze([radiusM, 0, 0] as const), Object.freeze([0, 7500, 0] as const)));
  const target: Vector3 = Object.freeze([a, 0, 0] as const);
  const direction: Vector3 = Object.freeze([-1, 0, 0] as const);
  const before = structuredClone({ sensor, input, target, direction });
  validateSensor(sensor);
  const firstBasis = sensorBasis(sensor, input);
  assert.deepEqual(sensorBasis(sensor, input), firstBasis);
  assert.notEqual(sensorBasis(sensor, input).x, firstBasis.x);
  assert.equal(sensorCoversTarget(sensor, input, target), true);
  vectorNear(intersectEarthRay(input.positionM, direction)!, target, 2e-8);
  const firstFootprint = sensorFootprint(sensor, input);
  const secondFootprint = sensorFootprint(sensor, input);
  assert.deepEqual(firstFootprint, secondFootprint);
  assert.notEqual(firstFootprint, secondFootprint);
  assert.notEqual(firstFootprint[0], secondFootprint[0]);
  assert.deepEqual({ sensor, input, target, direction }, before);
});

test("range constraints bound slant range with zero disabling each bound", () => {
  const target = localTarget(0, 0);
  const rangeM = magnitude(subtract(target, state().positionM));
  near(rangeM, 10000, 1e-9);
  const unconstrained = { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 0, innerCutoutHalfAngleRad: 0 };
  assert.equal(sensorCoversTarget({ ...cone(), constraints: unconstrained }, state(), target), true);
  assert.equal(sensorCoversTarget({ ...cone(), constraints: { ...unconstrained, minimumRangeM: rangeM + 1 } }, state(), target), false);
  assert.equal(sensorCoversTarget({ ...cone(), constraints: { ...unconstrained, minimumRangeM: rangeM - 1 } }, state(), target), true);
  assert.equal(sensorCoversTarget({ ...cone(), constraints: { ...unconstrained, maximumRangeM: rangeM - 1 } }, state(), target), false);
  assert.equal(sensorCoversTarget({ ...cone(), constraints: { ...unconstrained, maximumRangeM: rangeM + 1 } }, state(), target), true);
});

test("inner cutout excludes the boresight cone while the annulus stays covered", () => {
  const constraints = { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 0, innerCutoutHalfAngleRad: 5 * degrees };
  const sensor = { ...cone(), constraints };
  assert.equal(sensorCoversTarget(sensor, state(), localTarget(0, 0)), false);
  assert.equal(sensorCoversTarget(sensor, state(), localTarget(4 * degrees, 0)), false);
  assert.equal(sensorCoversTarget(sensor, state(), localTarget(6 * degrees, 0)), true);
  assert.equal(sensorCoversTarget(sensor, state(), localTarget(19 * degrees, 0)), true);
  assert.equal(sensorCoversTarget(sensor, state(), localTarget(21 * degrees, 0)), false);
});

test("minimum elevation compares against the independently computed ground-horizon elevation", () => {
  const input = state();
  const subSatellite = ecefToGeodetic(eciToEcef(input).positionM);
  const targetEcefM = geodeticToEcef({ latitudeRad: subSatellite.latitudeRad, longitudeRad: subSatellite.longitudeRad + 0.5 * degrees, heightM: 0 });
  const targetEciM = ecefToEci({ frame: "ECEF", timeUnixS: input.timeUnixS, positionM: targetEcefM, velocityMps: [0, 0, 0] }).positionM;
  const geodetic = ecefToGeodetic(targetEcefM);
  const observed = observeGroundStation({ ...geodetic, minimumElevationRad: 0 }, eciToEcef(input));
  assert.ok(observed.elevationRad > 0 && observed.elevationRad < Math.PI / 2);
  const base = { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 0, innerCutoutHalfAngleRad: 0 };
  assert.equal(sensorCoversTarget({ ...cone(), constraints: base }, input, targetEciM), true);
  assert.equal(sensorCoversTarget({ ...cone(), constraints: { ...base, minimumElevationRad: observed.elevationRad - 1e-6 } }, input, targetEciM), true);
  assert.equal(sensorCoversTarget({ ...cone(), constraints: { ...base, minimumElevationRad: observed.elevationRad + 1e-3 } }, input, targetEciM), false);
  assert.equal(sensorCoversTarget({ ...cone(), constraints: { ...base, minimumElevationRad: Math.PI / 2 } }, input, targetEciM), false);
});

test("constraint validation rejects malformed, negative, inverted and FOV-swallowing values", () => {
  const base = { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 0, innerCutoutHalfAngleRad: 0 };
  const invalid: readonly unknown[] = [null, [], "x", { ...base, minimumRangeM: -1 }, { ...base, maximumRangeM: -1 }, { ...base, minimumElevationRad: -1e-9 }, { ...base, minimumElevationRad: Math.PI / 2 + 1e-9 }, { ...base, innerCutoutHalfAngleRad: -1e-9 }, { ...base, innerCutoutHalfAngleRad: Math.PI / 2 }, { ...base, minimumRangeM: 2000, maximumRangeM: 1000 }, { ...base, minimumRangeM: 1000, maximumRangeM: 1000 }, { ...base, innerCutoutHalfAngleRad: 20 * degrees }, { ...base, innerCutoutHalfAngleRad: 21 * degrees }, { ...base, minimumRangeM: NaN }];
  for (const constraints of invalid) {
    assert.throws(() => validateSensor({ ...cone(), constraints } as Sensor), RangeError);
  }
  const corner = Math.atan(Math.hypot(Math.tan(20 * degrees), Math.tan(5 * degrees)));
  assert.throws(() => validateSensor({ ...rectangle(), constraints: { ...base, innerCutoutHalfAngleRad: corner + 1e-9 } }), /field of regard/i);
  assert.equal(validateSensor({ ...rectangle(), constraints: { ...base, innerCutoutHalfAngleRad: corner - 1e-6 } }), undefined);
  assert.equal(validateSensor({ ...cone(), constraints: { ...base, minimumRangeM: 1000, maximumRangeM: 2000, minimumElevationRad: 0.1, innerCutoutHalfAngleRad: 0.05 } }), undefined);
});

test("radar pointing scans the local horizon at the tilt angle and advances azimuth at the sweep rate", () => {
  const radiusM = WGS84_SEMI_MAJOR_AXIS_M + 500_000;
  const state: CartesianState<"ECI"> = { frame: "ECI", timeUnixS: 1000, positionM: [radiusM, 0, 0], velocityMps: [0, 7600, 0] };
  const tiltRad = 10 * Math.PI / 180;
  const radar = (): Sensor => ({ id: "radar", name: "Radar", geometry: { shape: "cone", halfAngleRad: 0.05 }, pointing: { mode: "radar", referenceUnixS: 1000, rateRadS: 0.1, direction: "cw", phaseRad: 0, tiltRad } });
  const at = (timeUnixS: number): Vector3 => sensorBasis(radar(), { ...state, timeUnixS }).z;
  const up: Vector3 = [1, 0, 0];
  for (const time of [1000, 1005, 1012.5]) assert.ok(Math.abs(Math.asin(dot(at(time), up)) - tiltRad) < 1e-12);
  const east: Vector3 = [0, 1, 0];
  assert.ok(Math.abs(dot(at(1000), east) - Math.cos(tiltRad)) < 1e-12);
  const quarterTurn = at(1000 + Math.PI / 2 / 0.1);
  assert.ok(Math.abs(dot(quarterTurn, [0, 0, 1]) - Math.cos(tiltRad)) < 1e-9);
  validateSensor(radar());
  assert.throws(() => validateSensor({ ...radar(), pointing: { mode: "radar", referenceUnixS: 0, rateRadS: 0.1, direction: "cw", phaseRad: 0, tiltRad: Math.PI / 2 } }));
});

test("ground raster pointing steps a serpentine azimuth/elevation grid above the horizon; fixed and target default to nadir", () => {
  const radiusM = WGS84_SEMI_MAJOR_AXIS_M + 500_000;
  const state: CartesianState<"ECI"> = { frame: "ECI", timeUnixS: 0, positionM: [radiusM, 0, 0], velocityMps: [0, 7600, 0] };
  const pointing: SensorPointing = { mode: "rasterGround", referenceUnixS: 0, azimuthStepRad: 0.1, elevationStepRad: 0.05, azimuthCount: 3, elevationCount: 2, dwellS: 1, elevationCenterRad: 0.2 };
  const sensor: Sensor = { id: "raster", name: "Raster", geometry: { shape: "cone", halfAngleRad: 0.05 }, pointing };
  validateSensor(sensor);
  const look = (timeUnixS: number): { azimuth: number; elevation: number } => {
    const z = sensorBasis(sensor, { ...state, timeUnixS }).z;
    return { azimuth: Math.atan2(z[2], z[1]), elevation: Math.asin(z[0]) };
  };
  const expected = [[-0.1, 0.175], [0, 0.175], [0.1, 0.175], [0.1, 0.225], [0, 0.225], [-0.1, 0.225]];
  expected.forEach(([azimuth, elevation], cell) => {
    const actual = look(cell + 0.5);
    assert.ok(Math.abs(actual.azimuth - azimuth!) < 1e-12 && Math.abs(actual.elevation - elevation!) < 1e-12, `cell ${cell}`);
  });
  const nadir = sensorBasis({ ...sensor, pointing: { mode: "nadir" } }, state);
  for (const mode of ["fixed", "target"] as const) assert.deepEqual(sensorBasis({ ...sensor, pointing: { mode } }, state), nadir);
});
