import assert from "node:assert/strict";
import test from "node:test";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { ecefToEci, eciToEcef } from "../../src/core/frames/frames.ts";
import { ecefToGeodetic, geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { createDefaultSensorAdvanced } from "../../src/core/scenario/mission.ts";
import { compileSensorExpression, evaluateSensorExpression, SENSOR_EXPRESSION_EXAMPLES } from "../../src/core/sensors/sensor-expression.ts";
import { earthFixedVelocityEci, hasExtendedConstraints, sensorBasis, sensorCoversTarget, validateSensor } from "../../src/core/sensors/sensors.ts";
import { sunPositionEciM } from "../../src/core/environment/sun.ts";
import type { CartesianState, Sensor, SensorConstraints, Vector3 } from "../../src/core/types.ts";
import { magnitude, scale } from "../../src/core/vector.ts";

const degrees = Math.PI / 180;
const timeUnixS = 946728000; // 2000-01-01 12:00 UTC
const base: SensorConstraints = { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 0, innerCutoutHalfAngleRad: 0 };

// A satellite 500 km above the sub-solar point, so the target below is in daylight.
function sunlitState(): CartesianState<"ECI"> {
  const sun = sunPositionEciM(timeUnixS);
  const up = scale(sun, 1 / magnitude(sun));
  return { frame: "ECI", timeUnixS, positionM: scale(up, WGS84_SEMI_MAJOR_AXIS_M + 500_000), velocityMps: [0, 0, 7600] };
}
function nightState(): CartesianState<"ECI"> {
  const day = sunlitState();
  return { ...day, positionM: scale(day.positionM, -1) };
}
// Ground point offset from the sub-satellite point.
function groundTarget(input: CartesianState<"ECI">, dLonDeg = 1): Vector3 {
  const sub = ecefToGeodetic(eciToEcef(input).positionM);
  const ecef = geodeticToEcef({ latitudeRad: sub.latitudeRad, longitudeRad: sub.longitudeRad + dLonDeg * degrees, heightM: 0 });
  return ecefToEci({ frame: "ECEF", timeUnixS, positionM: ecef, velocityMps: [0, 0, 0] }).positionM;
}
function sensor(constraints: Partial<SensorConstraints>, expression = "offNadirDeg"): Sensor {
  const advanced = createDefaultSensorAdvanced();
  return { id: "s", name: "s", geometry: { shape: "cone", halfAngleRad: 30 * degrees }, pointing: { mode: "nadir" }, constraints: { ...base, ...constraints }, advanced: { ...advanced, custom: { ...advanced.custom, expression } } };
}

test("base constraints do not trigger the extended path", () => {
  assert.equal(hasExtendedConstraints(sensor({})), false);
  assert.equal(hasExtendedConstraints(sensor({ targetLighting: "any" })), false);
  assert.equal(hasExtendedConstraints(sensor({ sunExclusionRad: 5 * degrees })), true);
  assert.equal(hasExtendedConstraints(sensor({ expressionGate: { minValue: 0, maxValue: 1 } })), true);
});

test("target and satellite lighting", () => {
  const day = sunlitState();
  const night = nightState();
  assert.equal(sensorCoversTarget(sensor({ targetLighting: "sunlit" }), day, groundTarget(day)), true);
  assert.equal(sensorCoversTarget(sensor({ targetLighting: "shadow" }), day, groundTarget(day)), false);
  assert.equal(sensorCoversTarget(sensor({ targetLighting: "shadow" }), night, groundTarget(night)), true);
  assert.equal(sensorCoversTarget(sensor({ satelliteLighting: "sunlit" }), day, groundTarget(day)), true);
  assert.equal(sensorCoversTarget(sensor({ satelliteLighting: "shadow" }), night, groundTarget(night)), true);
  assert.equal(sensorCoversTarget(sensor({ satelliteLighting: "sunlit" }), night, groundTarget(night)), false);
});

test("sun elevation and incidence windows", () => {
  const day = sunlitState();
  const target = groundTarget(day, 1);
  assert.equal(sensorCoversTarget(sensor({ sunElevationMinRad: 60 * degrees }), day, target), true);
  assert.equal(sensorCoversTarget(sensor({ sunElevationMaxRad: 60 * degrees }), day, target), false);
  // 1° of longitude from 500 km is ~11° incidence.
  assert.equal(sensorCoversTarget(sensor({ incidenceMaxRad: 20 * degrees }), day, target), true);
  assert.equal(sensorCoversTarget(sensor({ incidenceMinRad: 20 * degrees }), day, target), false);
});

test("sun exclusion rejects a line of sight toward the Sun", () => {
  const day = sunlitState();
  // Looking down, the Sun is behind the satellite: ~180° from the line of sight.
  assert.equal(sensorCoversTarget(sensor({ sunExclusionRad: 90 * degrees }), day, groundTarget(day)), true);
  const zenith: Sensor = { ...sensor({ sunExclusionRad: 10 * degrees }), pointing: { mode: "zenith" } };
  const above = scale(day.positionM, 1.5);
  assert.equal(sensorCoversTarget(zenith, day, above), false);
  assert.equal(sensorCoversTarget({ ...zenith, constraints: base }, day, above), true);
});

test("earth limb exclusion keeps targets away from the horizon", () => {
  const day = sunlitState();
  assert.equal(sensorCoversTarget(sensor({ earthLimbExclusionRad: 5 * degrees }), day, groundTarget(day, 1)), true);
  const wide: Sensor = { ...sensor({ earthLimbExclusionRad: 5 * degrees }), geometry: { shape: "cone", halfAngleRad: 80 * degrees } };
  // ~21° of longitude from 500 km sits right at the limb.
  assert.equal(sensorCoversTarget(wide, day, groundTarget(day, 21.5)), false);
});

test("angular rate uses the supplied target velocity", () => {
  const day = sunlitState();
  const target = groundTarget(day);
  const limited = sensor({ maximumAngularRateRadS: 0.1 * degrees });
  assert.equal(sensorCoversTarget(limited, day, target), false);
  assert.equal(sensorCoversTarget(sensor({ maximumAngularRateRadS: 5 * degrees }), day, target), true);
  // A target co-moving with the satellite has zero line-of-sight rate.
  assert.equal(sensorCoversTarget(limited, day, target, undefined, day.velocityMps), true);
  assert.ok(magnitude(earthFixedVelocityEci(target, timeUnixS)) > 300);
});

test("expression gate matches direct evaluation", () => {
  const day = sunlitState();
  const target = groundTarget(day, 1);
  const probe = sensor({});
  const geodetic = ecefToGeodetic(eciToEcef({ frame: "ECI", timeUnixS, positionM: target, velocityMps: [0, 0, 0] }).positionM);
  const value = evaluateSensorExpression(compileSensorExpression("offNadirDeg"), probe, day, sensorBasis(probe, day), { positionEciM: target, velocityEciMps: earthFixedVelocityEci(target, timeUnixS), ...geodetic });
  assert.equal(sensorCoversTarget(sensor({ expressionGate: { minValue: value - 0.5, maxValue: value + 0.5 } }), day, target), true);
  assert.equal(sensorCoversTarget(sensor({ expressionGate: { minValue: value + 0.5, maxValue: 90 } }), day, target), false);
});

test("validation rejects bad extended constraints", () => {
  assert.doesNotThrow(() => validateSensor(sensor({ sunExclusionRad: 30 * degrees, targetLighting: "sunlit", expressionGate: { minValue: 0, maxValue: 10 } })));
  assert.throws(() => validateSensor(sensor({ incidenceMinRad: 50 * degrees, incidenceMaxRad: 10 * degrees })), RangeError);
  assert.throws(() => validateSensor(sensor({ targetLighting: "dusk" as never })), RangeError);
  assert.throws(() => validateSensor(sensor({ expressionGate: { minValue: 0, maxValue: 1 } }, "")), RangeError);
  assert.throws(() => validateSensor(sensor({ expressionGate: { minValue: 0, maxValue: 1 } }, "notAVariable + 1")));
});

test("starter examples compile", () => {
  for (const example of Object.values(SENSOR_EXPRESSION_EXAMPLES)) assert.doesNotThrow(() => compileSensorExpression(example.source), example.label);
});

test("attitude-ring offsets turn body-mounted sensors by the same angle", async () => {
  const { mountedSensors } = await import("../../src/core/sensors/sensors.ts");
  const { satelliteBodyAxes, bodyAxesEci } = await import("../../src/core/spacecraft/attitude.ts");
  const day = sunlitState();
  const attitude = { mode: "alignConstrain", primaryBody: [0, 0, 1], primaryTarget: "nadir", secondaryBody: [1, 0, 0], secondaryTarget: "velocity" } as const;
  const base = sensor({});
  const plain = sensorBasis(base, day);
  for (const offset of [{ azimuthRad: 0, elevationRad: 10 * degrees }, { azimuthRad: 30 * degrees, elevationRad: -20 * degrees }]) {
    const [mounted] = mountedSensors({ sensors: [base], bus: { attitude, attitudeOffset: offset } });
    const turned = sensorBasis(mounted!, day);
    // The boresight moves by exactly the angle the body's +Z moves.
    const nominal = bodyAxesEci(attitude, day).z;
    const body = satelliteBodyAxes({ attitude, attitudeOffset: offset }, day).z;
    const angle = (a: Vector3, b: Vector3): number => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])));
    assert.ok(Math.abs(angle(plain.z, turned.z) - angle(nominal, body)) < 1e-9);
    assert.ok(angle(plain.z, turned.z) > 1 * degrees);
  }
  assert.equal(mountedSensors({ sensors: [base], bus: { attitude, attitudeOffset: { azimuthRad: 0, elevationRad: 0 } } })[0], base);
});
