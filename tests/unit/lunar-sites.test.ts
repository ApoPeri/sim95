import assert from "node:assert/strict";
import test from "node:test";
import { DEG_TO_RAD } from "../../src/core/constants.ts";
import { MOON_RADIUS_M, moonPositionEciM } from "../../src/core/environment/moon.ts";
import { observeSite, sitePosition } from "../../src/core/scenario/ground-sites.ts";
import { createDefaultMission, simulateMission, validateMission } from "../../src/core/scenario/mission.ts";
import { predictContacts } from "../../src/core/access/contacts.ts";
import type { Mission, Vector3 } from "../../src/core/types.ts";

const t = 1_780_000_000;
const sub = (a: Vector3, b: Vector3): Vector3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (v: Vector3): number => Math.hypot(...v);

test("a lunar site sits on the Moon's surface and turns with it", () => {
  const site = { latitudeRad: 10 * DEG_TO_RAD, longitudeRad: 20 * DEG_TO_RAD, heightM: 0, minimumElevationRad: 0 };
  const now = sitePosition(site, "moon", t).eciPositionM;
  assert.ok(Math.abs(len(sub(now, moonPositionEciM(t))) - MOON_RADIUS_M) < 1e-3, "on the mean sphere");
  // The near side (longitude 0) faces Earth.
  const nearSide = sitePosition({ ...site, latitudeRad: 0, longitudeRad: 0 }, "moon", t).eciPositionM;
  assert.ok(len(nearSide) < len(moonPositionEciM(t)), "near side is closer to Earth");
  // Earth is high in the near-side sky and below the far side's horizon.
  const earth = { frame: "ECI" as const, timeUnixS: t, positionM: [0, 0, 0] as Vector3, velocityMps: [0, 0, 0] as Vector3 };
  const fromNear = observeSite({ ...site, latitudeRad: 0, longitudeRad: 0 }, "moon", { ...earth, positionM: [1, 0, 0] });
  assert.ok(fromNear.elevationRad > 70 * DEG_TO_RAD, `Earth elevation from the near side ${fromNear.elevationRad / DEG_TO_RAD}`);
  const fromFar = observeSite({ ...site, latitudeRad: 0, longitudeRad: Math.PI }, "moon", { ...earth, positionM: [1, 0, 0] });
  assert.ok(fromFar.elevationRad < -70 * DEG_TO_RAD && !fromFar.visible, "far side cannot see Earth");
});

test("lunar stations and movers validate, snapshot on the Moon and get contact windows", () => {
  const base = createDefaultMission();
  const mission: Mission = {
    ...base,
    satellites: [{ ...base.satellites[0]!, groupId: null, sensors: [], id: "lunar-sat", centralBody: "moon", propagator: "numerical", orbit: { semiMajorAxisM: MOON_RADIUS_M + 100_000, eccentricity: 0, inclinationRad: 90 * DEG_TO_RAD, raanRad: 90 * DEG_TO_RAD, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS: base.epochUnixS } }],
    stations: [{ id: "shackleton", name: "Shackleton", body: "moon", position: { latitudeRad: -89.9 * DEG_TO_RAD, longitudeRad: 0, heightM: 0, minimumElevationRad: 5 * DEG_TO_RAD } }],
    movers: [{ id: "rover", name: "Rover", type: "vehicle", color: "#ffffff", loop: false, startUnixS: base.epochUnixS, body: "moon", waypoints: [{ timeS: 0, latitudeRad: 0, longitudeRad: 0, heightM: 0 }, { timeS: 3600, latitudeRad: 0.01, longitudeRad: 0.01, heightM: 0 }] }],
    groups: [],
  };
  validateMission(mission);
  const snapshot = simulateMission(mission, base.epochUnixS + 600);
  const moon = moonPositionEciM(snapshot.timeUnixS);
  for (const site of [...snapshot.stations, ...snapshot.movers]) assert.ok(Math.abs(len(sub(site.eciPositionM, moon)) - MOON_RADIUS_M) < 1, `${site.id} on the Moon`);
  // Lunar elements use ECI-parallel axes; the Moon's pole (RA 270°, dec 66.5°) lies in a
  // 90°-inclined plane only at RAAN 90°.
  const windows = predictContacts(mission, "lunar-sat", "shackleton", { startUnixS: base.epochUnixS, durationS: 6 * 3600, stepS: 30 });
  assert.ok(windows.length >= 1, "a polar orbiter passes over the south pole");
  assert.throws(() => validateMission({ ...mission, stations: [{ ...mission.stations[0]!, body: "mars" as "moon" }] }), /body must be earth or moon/);
});
