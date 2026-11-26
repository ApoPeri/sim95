import assert from "node:assert/strict";
import test from "node:test";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { propagateSatellite } from "../../src/core/propagation/orbit.ts";
import { computeRpoTrail, rpoFrameBasis, rpoRelativePosition, rpoState } from "../../src/core/maneuvers/rpo.ts";
import type { OrbitalElements, SatelliteAsset, Vector3 } from "../../src/core/types.ts";
import { magnitude, subtract } from "../../src/core/vector.ts";

const radiusM = WGS84_SEMI_MAJOR_AXIS_M + 500000;
const epoch = 946728000;

function vectorNear(actual: Vector3, expected: Vector3, tolerance = 1e-6): void {
  for (const index of [0, 1, 2] as const) assert.ok(Math.abs(actual[index] - expected[index]) <= tolerance, `${actual} != ${expected}`);
}

function satellite(id: string, orbit: Partial<OrbitalElements> = {}): SatelliteAsset {
  return {
    id, name: id, color: "#fff", groupId: "g", sensors: [],
    orbit: { semiMajorAxisM: radiusM, eccentricity: 0, inclinationRad: 0, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: epoch, ...orbit },
  };
}

test("rpoFrameBasis RTN/LVLH gives radial/along-track/cross-track for a circular equatorial orbit", () => {
  // At mean anomaly 0 the satellite sits at [R,0,0] moving +y (prograde equatorial).
  const chief = propagateSatellite(satellite("chief"), epoch);
  vectorNear(chief.positionM, [radiusM, 0, 0], 1);
  const rtn = rpoFrameBasis(chief, "RTN");
  vectorNear(rtn.x, [1, 0, 0]); // radial
  vectorNear(rtn.y, [0, 1, 0]); // along-track
  vectorNear(rtn.z, [0, 0, 1]); // cross-track
  const lvlh = rpoFrameBasis(chief, "LVLH");
  vectorNear(lvlh.x, rtn.x); vectorNear(lvlh.y, rtn.y); vectorNear(lvlh.z, rtn.z);
  const eci = rpoFrameBasis(chief, "ECI");
  vectorNear(eci.x, [1, 0, 0]); vectorNear(eci.y, [0, 1, 0]); vectorNear(eci.z, [0, 0, 1]);
});

test("rpoRelativePosition expresses the deputy offset in the chief frame", () => {
  const chief = propagateSatellite(satellite("chief"), epoch);
  const basis = rpoFrameBasis(chief, "RTN");
  // Deputy 100 m radially above and 50 m along-track ahead of the chief.
  const deputy = { ...chief, positionM: [radiusM + 100, 50, 0] as Vector3 };
  vectorNear(rpoRelativePosition(chief, deputy, basis), [100, 50, 0]);
});

test("rpoState returns null for a same-asset pair and the relative position otherwise", () => {
  const chief = satellite("chief");
  assert.equal(rpoState(chief, chief, epoch, "RTN"), null);
  const deputy = satellite("deputy", { meanAnomalyRad: 0.001 });
  const state = rpoState(chief, deputy, epoch, "RTN");
  assert.ok(state !== null);
  assert.ok(Math.abs(magnitude(state.relative) - magnitude(subtract(state.deputyEci.positionM, state.chiefEci.positionM))) <= 1e-6);
});

test("computeRpoTrail anchors the deputy's relative history at the chief's current position", () => {
  const chief = satellite("chief");
  const deputy = satellite("deputy", { meanAnomalyRad: 0.002 });
  const times = [epoch - 60, epoch - 30, epoch];
  const trail = computeRpoTrail(chief, deputy, epoch, times, "RTN");
  assert.ok(trail !== null);
  assert.equal(trail.points.length, 3);
  // Each point = chiefCurrent + (deputy(t) - chief(t)); the last point is the deputy's current position.
  const last = trail.points[trail.points.length - 1]!;
  vectorNear(last, trail.deputyEci.positionM, 1);
  // The trail is the relative-motion curve around the chief — points stay near the chief.
  for (const point of trail.points) {
    assert.ok(magnitude(subtract(point, trail.chiefEci.positionM)) < radiusM, "trail point should be near the chief");
  }
});
