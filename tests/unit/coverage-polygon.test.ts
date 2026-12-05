import assert from "node:assert/strict";
import test from "node:test";
import { parseCoveragePolygon, polygonBounds, unwrapPolygonDeg, wrapLongitudeDeg } from "../../src/app/coverage-polygon.ts";

test("polygon text reads one latitude, longitude pair per line or per semicolon", () => {
  assert.deepEqual(parseCoveragePolygon("40, -10\n 50 5 \n\n35,20"), [[40, -10], [50, 5], [35, 20]]);
  assert.deepEqual(parseCoveragePolygon("1,2; 3,4; 5,6"), [[1, 2], [3, 4], [5, 6]]);
  assert.deepEqual(polygonBounds([[40, -10], [50, 5], [35, 20]]), [35, 50, -10, 20]);
});

test("polygon text names the first bad point", () => {
  assert.throws(() => parseCoveragePolygon("1,2\n3,4"), /at least three/);
  assert.throws(() => parseCoveragePolygon("1,2\nnorth,4\n5,6"), /point 2/);
  assert.throws(() => parseCoveragePolygon("1,2\n3,4\n95,6"), /point 3: latitude/);
  assert.throws(() => parseCoveragePolygon("1,2\n3,190\n5,6"), /point 2: longitude/);
});

test("a polygon may cross the ±180° meridian; its bounds then run west > east", () => {
  const pacific = parseCoveragePolygon("-10, 170\n-10, -170\n10, -170\n10, 170");
  assert.deepEqual(unwrapPolygonDeg(pacific), [[-10, 170], [-10, 190], [10, 190], [10, 170]]);
  assert.deepEqual(polygonBounds(pacific), [-10, 10, 170, -170]);
  // Starting east of the meridian unwraps the other way, to the same box.
  assert.deepEqual(polygonBounds([[-10, -170], [-10, 170], [10, 170]]), [-10, 10, 170, -170]);
  // Touching ±180° without crossing keeps an ordinary box.
  assert.deepEqual(polygonBounds([[0, 170], [0, 180], [10, 175]]), [0, 10, 170, 180]);
});

test("a polygon that circles a pole is refused", () => {
  assert.throws(() => parseCoveragePolygon("60, 0\n60, 120\n60, -120"), /circle a pole/);
  assert.equal(wrapLongitudeDeg(190), -170);
  assert.equal(wrapLongitudeDeg(-190), 170);
  assert.equal(wrapLongitudeDeg(180), 180);
  assert.equal(wrapLongitudeDeg(-180), -180);
});
