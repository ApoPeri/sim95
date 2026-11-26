import assert from "node:assert/strict";
import test from "node:test";
import { dilutionOfPrecision, nadirGsd, rfLinkBudget } from "../../src/core/network/engineering.ts";
import type { Vector3 } from "../../src/core/types.ts";

function near(actual: number, expected: number, tolerance = 1e-12): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

const rfInput = Object.freeze({
  rangeM: 1000,
  frequencyHz: 1e9,
  transmitPowerW: 10,
  transmitGainDbi: 3,
  receiveGainDbi: 5,
  lossDb: 2,
  bandwidthHz: 1e6,
  noiseTemperatureK: 290,
  requiredSnrDb: 10,
});

const inverseRootThree = 1 / Math.sqrt(3);
const tetrahedron: readonly Vector3[] = Object.freeze([
  Object.freeze([inverseRootThree, inverseRootThree, inverseRootThree] as const),
  Object.freeze([inverseRootThree, -inverseRootThree, -inverseRootThree] as const),
  Object.freeze([-inverseRootThree, inverseRootThree, -inverseRootThree] as const),
  Object.freeze([-inverseRootThree, -inverseRootThree, inverseRootThree] as const),
]);

const zenithAndHorizon: readonly Vector3[] = [[0, 0, 1], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]];

test("RF reference at 1 GHz and 1 km uses free-space loss and kTB in SI", () => {
  const result = rfLinkBudget(rfInput);
  near(result.freeSpaceLossDb, 92.44778322188337, 1e-11);
  near(result.receivedPowerDbw, -76.44778322188337, 1e-11);
  near(result.noisePowerDbw, -143.97518719422808, 1e-11);
  near(result.snrDb, 67.52740397234471, 1e-11);
  near(result.marginDb, 57.52740397234471, 1e-11);
});

test("RF obeys independently known logarithmic range, frequency, power, gain, and noise scaling", () => {
  const base = rfLinkBudget(rfInput);
  for (const key of ["rangeM", "frequencyHz"] as const) {
    const changed = rfLinkBudget({ ...rfInput, [key]: rfInput[key] * 10 });
    near(changed.freeSpaceLossDb - base.freeSpaceLossDb, 20);
    near(changed.snrDb - base.snrDb, -20);
  }
  near(rfLinkBudget({ ...rfInput, transmitPowerW: 100 }).snrDb - base.snrDb, 10);
  for (const key of ["transmitGainDbi", "receiveGainDbi"] as const) {
    near(rfLinkBudget({ ...rfInput, [key]: rfInput[key] + 7 }).snrDb - base.snrDb, 7);
  }
  near(rfLinkBudget({ ...rfInput, lossDb: 9 }).snrDb - base.snrDb, -7);
  for (const key of ["bandwidthHz", "noiseTemperatureK"] as const) {
    near(rfLinkBudget({ ...rfInput, [key]: rfInput[key] * 10 }).snrDb - base.snrDb, -10);
  }
  const changedRequirement = rfLinkBudget({ ...rfInput, requiredSnrDb: 17 });
  near(changedRequirement.snrDb, base.snrDb);
  near(changedRequirement.marginDb - base.marginDb, -7);
});

test("RF rejects nonphysical magnitudes and nonfinite inputs, allows signed gains and required SNR", () => {
  for (const key of ["rangeM", "frequencyHz", "transmitPowerW", "bandwidthHz", "noiseTemperatureK"] as const) {
    for (const invalid of [0, -1, NaN, Infinity, -Infinity]) {
      assert.throws(() => rfLinkBudget({ ...rfInput, [key]: invalid }), RangeError);
    }
  }
  for (const key of ["transmitGainDbi", "receiveGainDbi", "lossDb", "requiredSnrDb"] as const) {
    for (const invalid of [NaN, Infinity, -Infinity]) {
      assert.throws(() => rfLinkBudget({ ...rfInput, [key]: invalid }), RangeError);
    }
  }
  assert.throws(() => rfLinkBudget({ ...rfInput, lossDb: -1 }), RangeError);
  assert.ok(Number.isFinite(rfLinkBudget({ ...rfInput, transmitGainDbi: -20, receiveGainDbi: -10, requiredSnrDb: -5, lossDb: 0 }).marginDb));
  assert.throws(() => rfLinkBudget({ ...rfInput, transmitGainDbi: Number.MAX_VALUE, receiveGainDbi: Number.MAX_VALUE }), RangeError);
});

test("RF computes in log space without overflowing otherwise representable results", () => {
  const result = rfLinkBudget({ ...rfInput, rangeM: 1e200, frequencyHz: 1e200, bandwidthHz: 1e200, noiseTemperatureK: 1e200 });
  assert.ok(Object.values(result).every(Number.isFinite));
  near(result.freeSpaceLossDb, 7852.447783221883, 1e-9);
});

test("nadir GSD is the small-angle height times pixel pitch over focal length approximation", () => {
  near(nadirGsd(500000, 5e-6, 0.5), 5);
  near(nadirGsd(1000000, 5e-6, 0.5), 10);
  near(nadirGsd(500000, 10e-6, 0.5), 10);
  near(nadirGsd(500000, 5e-6, 1), 2.5);
  for (const invalid of [0, -1, NaN, Infinity, -Infinity]) {
    assert.throws(() => nadirGsd(invalid, 5e-6, 0.5), RangeError);
    assert.throws(() => nadirGsd(500000, invalid, 0.5), RangeError);
    assert.throws(() => nadirGsd(500000, 5e-6, invalid), RangeError);
  }
  assert.throws(() => nadirGsd(Number.MAX_VALUE, 1, Number.MIN_VALUE), RangeError);
});

test("nadir GSD avoids intermediate overflow and reports unrepresentable results", () => {
  near(nadirGsd(1e200, 1e200, 1e200) / 1e200, 1);
  near(nadirGsd(1e-200, 1e200, 1e-200) / 1e200, 1);
  near(nadirGsd(1e200, 1e-200, 1e200) / 1e-200, 1);
  assert.throws(() => nadirGsd(Number.MIN_VALUE, Number.MIN_VALUE, 1), RangeError);
});

test("tetrahedral unit LOS geometry has analytic isotropic covariance diag(3/4,3/4,3/4,1/4)", () => {
  const result = dilutionOfPrecision(tetrahedron);
  assert.ok(result);
  near(result.hdop, Math.sqrt(1.5));
  near(result.vdop, Math.sqrt(0.75));
  near(result.pdop, 1.5);
  near(result.tdop, 0.5);
  near(result.gdop, Math.sqrt(2.5));
});

test("zenith and four cardinal horizon rays separate vertical-clock covariance", () => {
  const result = dilutionOfPrecision(zenithAndHorizon);
  assert.ok(result);
  near(result.hdop, 1);
  near(result.vdop, Math.sqrt(1.25));
  near(result.pdop, 1.5);
  near(result.tdop, 0.5);
  near(result.gdop, Math.sqrt(2.5));
  const repeated = dilutionOfPrecision([...zenithAndHorizon, ...zenithAndHorizon]);
  assert.ok(repeated);
  for (const key of ["hdop", "vdop", "pdop", "tdop", "gdop"] as const) near(repeated[key], result[key] / Math.SQRT2);
});

test("DOP horizontal circular rotations and row permutations preserve the analytic result", () => {
  for (let index = 0; index < 24; index += 1) {
    const angle = index * Math.PI / 12;
    const rotated = zenithAndHorizon.map(([east, north, up]): Vector3 => [
      east * Math.cos(angle) - north * Math.sin(angle),
      east * Math.sin(angle) + north * Math.cos(angle),
      up,
    ]).reverse();
    const result = dilutionOfPrecision(rotated);
    assert.ok(result);
    near(result.hdop, 1);
    near(result.vdop, Math.sqrt(1.25));
    near(result.tdop, 0.5);
  }
});

test("DOP vertical-plane rotations transform anisotropic covariance and preserve PDOP and clock DOP", () => {
  for (let index = 0; index < 24; index += 1) {
    const angle = index * Math.PI / 12;
    const cosine = Math.cos(angle);
    const sine = Math.sin(angle);
    const rotated = zenithAndHorizon.map(([east, north, up]): Vector3 => [
      east * cosine + up * sine,
      north,
      -east * sine + up * cosine,
    ]);
    const result = dilutionOfPrecision(rotated);
    assert.ok(result);
    near(result.hdop, Math.sqrt(0.5 + 0.5 * cosine * cosine + 1.25 * sine * sine));
    near(result.vdop, Math.sqrt(0.5 * sine * sine + 1.25 * cosine * cosine));
    near(result.pdop, 1.5);
    near(result.tdop, 0.5);
    near(result.gdop, Math.sqrt(2.5));
  }
});

test("DOP rejects insufficient and singular geometry rather than regularizing", () => {
  assert.equal(dilutionOfPrecision([]), null);
  assert.equal(dilutionOfPrecision(tetrahedron.slice(0, 3)), null);
  assert.equal(dilutionOfPrecision(Array.from({ length: 8 }, (): Vector3 => [0, 0, 1])), null);
  assert.equal(dilutionOfPrecision([[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]]), null);
  for (const elevation of [0, 0.3, Math.PI / 2]) {
    const sameElevation = Array.from({ length: 16 }, (_, index): Vector3 => [
      Math.cos(elevation) * Math.cos(index * Math.PI / 8),
      Math.cos(elevation) * Math.sin(index * Math.PI / 8),
      Math.sin(elevation),
    ]);
    assert.equal(dilutionOfPrecision(sameElevation), null);
  }
});

test("rank-aware DOP retains large finite dilution for resolvable weak geometry", () => {
  const up = 1e-5;
  const horizontal = Math.sqrt(1 - up * up);
  const result = dilutionOfPrecision([[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -horizontal, up]]);
  assert.ok(result);
  assert.ok(result.vdop > 1e5);
  assert.ok(Object.values(result).every(Number.isFinite));
  const unresolvable = 1e-16;
  assert.equal(dilutionOfPrecision([[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, unresolvable]]), null);
});

test("DOP requires finite unit-length ENU LOS inputs including when fewer than four are supplied", () => {
  const invalidDirections = [
    [0, 0, 0], [2, 0, 0], [0, 0, 0.99], [NaN, 0, 1], [Infinity, 0, 0], [-Infinity, 0, 0], [1, 0], [1, 0, 0, 0],
  ] as unknown as readonly Vector3[];
  for (const direction of invalidDirections) {
    assert.throws(() => dilutionOfPrecision([...tetrahedron, direction]), RangeError);
    assert.throws(() => dilutionOfPrecision([direction]), RangeError);
  }
});

test("engineering tools do not mutate inputs or share mutable result buffers", () => {
  const inputBefore = structuredClone(rfInput);
  const directionsBefore = structuredClone(tetrahedron);
  const firstRf = rfLinkBudget(rfInput);
  const firstDop = dilutionOfPrecision(tetrahedron);
  assert.deepEqual(rfInput, inputBefore);
  assert.deepEqual(tetrahedron, directionsBefore);
  assert.deepEqual(rfLinkBudget(rfInput), firstRf);
  assert.deepEqual(dilutionOfPrecision(tetrahedron), firstDop);
  assert.notEqual(rfLinkBudget(rfInput), firstRf);
  assert.notEqual(dilutionOfPrecision(tetrahedron), firstDop);
});
