import assert from "node:assert/strict";
import test from "node:test";
import { DEG_TO_RAD, WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { predictContacts } from "../../src/core/access/contacts.ts";
import { eciToEcef } from "../../src/core/frames/frames.ts";
import { ecefToGeodetic, geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { observeGroundStation } from "../../src/core/environment/observation.ts";
import { propagateSatellite } from "../../src/core/propagation/orbit.ts";
import { analyzeTargetPasses, activeTargetPasses, PASS_TRACK_KINDS, PASS_TRACK_SAMPLES, targetVisibilityFootprint } from "../../src/core/access/target-passes.ts";
import type { GroundStation, Mission, Vector3 } from "../../src/core/types.ts";
import { dot, magnitude, scale, subtract } from "../../src/core/vector.ts";

const epoch = 946728000;
const maskRad = 10 * DEG_TO_RAD;
const target: GroundStation = { latitudeRad: 41.7 * DEG_TO_RAD, longitudeRad: -87.7 * DEG_TO_RAD, heightM: 0, minimumElevationRad: maskRad };
const options = { startUnixS: epoch, durationS: 86400, stepS: 60, tracks: ["groundTrack"] as const };

function mission(inclinationDeg = 97.6, count = 3): Mission {
  return {
    version: 1, name: "Imaging passes", epochUnixS: epoch, groups: [], movers: [],
    stations: [{ id: "target", name: "Target", position: target }],
    satellites: Array.from({ length: count }, (_, index) => ({
      id: `sat-${index + 1}`, name: `Sat ${index + 1}`, color: "#00ffff", groupId: null, propagator: "twoBody" as const,
      orbit: {
        semiMajorAxisM: WGS84_SEMI_MAJOR_AXIS_M + 500_000, eccentricity: 0, inclinationRad: inclinationDeg * DEG_TO_RAD,
        raanRad: index * 2 * Math.PI / count, argumentOfPeriapsisRad: 0, meanAnomalyRad: index * 1.1, epochUnixS: epoch,
      },
      sensors: [],
    })),
  };
}

function elevationAt(input: Mission, satelliteId: string, timeUnixS: number): number {
  const satellite = input.satellites.find(asset => asset.id === satelliteId)!;
  return observeGroundStation(target, eciToEcef(propagateSatellite(satellite, timeUnixS))).elevationRad;
}

function centralAngleRad(first: Vector3, second: Vector3): number {
  return Math.acos(Math.min(1, Math.max(-1, dot(scale(first, 1 / magnitude(first)), scale(second, 1 / magnitude(second))))));
}

test("the visibility footprint is the ring where a satellite at the reference altitude sits on the elevation mask", () => {
  for (const [latitudeDeg, maskDeg, altitudeKm] of [[41.7, 10, 500], [0, 5, 500], [78, 10, 500], [-33, 20, 1200]] as const) {
    const station: GroundStation = { latitudeRad: latitudeDeg * DEG_TO_RAD, longitudeRad: -87.7 * DEG_TO_RAD, heightM: 0, minimumElevationRad: maskDeg * DEG_TO_RAD };
    const ring = targetVisibilityFootprint(station, altitudeKm * 1000, 36);
    assert.equal(ring.length, 36);
    for (const point of ring) {
      const geodetic = ecefToGeodetic(point);
      assert.ok(Math.abs(geodetic.heightM) < 1e-6);
      const overhead = geodeticToEcef({ ...geodetic, heightM: altitudeKm * 1000 });
      const elevationDeg = observeGroundStation(station, { frame: "ECEF", timeUnixS: epoch, positionM: overhead, velocityMps: [0, 0, 0] }).elevationRad / DEG_TO_RAD;
      assert.ok(Math.abs(elevationDeg - maskDeg) < 0.15, `elevation ${elevationDeg} versus mask ${maskDeg}`);
    }
  }
});

test("footprint radius grows with altitude, shrinks with the elevation mask, and rejects bad inputs", () => {
  const radius = (altitudeKm: number, maskDeg: number): number => {
    const station: GroundStation = { ...target, minimumElevationRad: maskDeg * DEG_TO_RAD };
    return centralAngleRad(geodeticToEcef({ ...station, heightM: 0 }), targetVisibilityFootprint(station, altitudeKm * 1000, 8)[0]!);
  };
  assert.ok(radius(1200, 10) > radius(500, 10));
  assert.ok(radius(500, 25) < radius(500, 10));
  assert.ok(radius(500, 0) > radius(500, 10));
  assert.throws(() => targetVisibilityFootprint(target, 0), RangeError);
  assert.throws(() => targetVisibilityFootprint(target, 500_000, 4), RangeError);
});

test("passes match the contact windows of every satellite and carry a ground track cropped to the visible arc", () => {
  const input = mission();
  const analysis = analyzeTargetPasses(input, "target", options);
  assert.ok(analysis.passes.length >= 6, `${analysis.passes.length} passes`);
  for (const satellite of input.satellites) {
    const windows = predictContacts(input, satellite.id, "target", options);
    const mine = analysis.passes.filter(pass => pass.satelliteId === satellite.id);
    assert.deepEqual(mine.map(pass => [pass.startUnixS, pass.endUnixS]), windows.map(window => [window.startUnixS, window.endUnixS]));
  }
  for (let index = 1; index < analysis.passes.length; index += 1) {
    assert.ok(analysis.passes[index]!.startUnixS >= analysis.passes[index - 1]!.startUnixS);
  }
  const footprintRadiusRad = centralAngleRad(geodeticToEcef({ ...target, heightM: 0 }), analysis.footprintEcefM[0]!);
  for (const pass of analysis.passes) {
    assert.equal(pass.tracks.groundTrack!.length, PASS_TRACK_SAMPLES);
    pass.tracks.groundTrack!.forEach((point, index) => {
      const timeUnixS = pass.startUnixS + pass.durationS * index / (PASS_TRACK_SAMPLES - 1);
      const elevationRad = elevationAt(input, pass.satelliteId, timeUnixS);
      assert.ok(elevationRad >= maskRad - 1e-4, `sample ${index} elevation ${elevationRad / DEG_TO_RAD} deg`);
      assert.ok(centralAngleRad(geodeticToEcef({ ...target, heightM: 0 }), point) <= footprintRadiusRad + 2e-3, `sample ${index} outside the footprint`);
      assert.ok(Math.abs(ecefToGeodetic(point).heightM) < 1e-6);
    });
    if (!pass.clippedStart) assert.ok(Math.abs(elevationAt(input, pass.satelliteId, pass.startUnixS) - maskRad) < 0.05 * DEG_TO_RAD);
    if (!pass.clippedEnd) assert.ok(Math.abs(elevationAt(input, pass.satelliteId, pass.endUnixS) - maskRad) < 0.05 * DEG_TO_RAD);
  }
});

test("each pass reports its highest elevation and anchors the annotation at that sub-satellite point", () => {
  const input = mission();
  const analysis = analyzeTargetPasses(input, "target", options);
  const stationEcefM = geodeticToEcef({ ...target, heightM: 0 });
  for (const pass of analysis.passes) {
    assert.ok(pass.maxElevationRad >= maskRad);
    assert.ok(pass.timeOfMaxElevationUnixS >= pass.startUnixS && pass.timeOfMaxElevationUnixS <= pass.endUnixS);
    // The highest point need not be the closest point of the track, but it always sits
    // above the mask, so it is inside both pass endpoints, which sit on the mask.
    const apexAngle = centralAngleRad(stationEcefM, pass.apex.groundTrack!);
    for (const endpoint of [pass.tracks.groundTrack![0]!, pass.tracks.groundTrack![PASS_TRACK_SAMPLES - 1]!]) {
      if (!pass.clippedStart && !pass.clippedEnd) assert.ok(apexAngle <= centralAngleRad(stationEcefM, endpoint) + 1e-9);
    }
    assert.ok(elevationAt(input, pass.satelliteId, pass.timeOfMaxElevationUnixS) >= pass.maxElevationRad - 1e-9);
  }
  const reference = analysis.referenceAltitudeM;
  assert.ok(reference > 500_000 && reference < 525_000, `reference altitude ${reference}`);
  for (const pass of analysis.passes) {
    for (const point of pass.tracks.groundTrack!) {
      const overhead = geodeticToEcef({ ...ecefToGeodetic(point), heightM: reference });
      assert.ok(observeGroundStation(target, { frame: "ECEF", timeUnixS: epoch, positionM: overhead, velocityMps: [0, 0, 0] }).elevationRad >= maskRad - 0.15 * DEG_TO_RAD);
    }
  }
});

test("active passes are the ones spanning the requested instant", () => {
  const analysis = analyzeTargetPasses(mission(), "target", options);
  const pass = analysis.passes[0]!;
  assert.deepEqual(activeTargetPasses(analysis, pass.startUnixS - 1).includes(pass), false);
  assert.ok(activeTargetPasses(analysis, (pass.startUnixS + pass.endUnixS) / 2).includes(pass));
  assert.ok(activeTargetPasses(analysis, pass.endUnixS).includes(pass));
  assert.deepEqual(activeTargetPasses(analysis, pass.endUnixS + 1e6), []);
});

test("a target the constellation never rises over reports no passes and no footprint", () => {
  const southern: Mission = { ...mission(0, 2), stations: [{ id: "target", name: "South", position: { latitudeRad: -85 * DEG_TO_RAD, longitudeRad: 0, heightM: 0, minimumElevationRad: maskRad } }] };
  const analysis = analyzeTargetPasses(southern, "target", options);
  assert.deepEqual(analysis.passes, []);
  assert.deepEqual(analysis.footprintEcefM, []);
  assert.equal(analysis.referenceAltitudeM, 0);
  assert.throws(() => analyzeTargetPasses(southern, "missing", options), RangeError);
});

test("a pass records every requested trail: the ground track, the Earth-fixed path and the inertial path", () => {
  const input = mission();
  const all = analyzeTargetPasses(input, "target", { ...options, tracks: PASS_TRACK_KINDS });
  const groundOnly = analyzeTargetPasses(input, "target", { ...options, tracks: ["groundTrack"] });
  assert.deepEqual(all.passes.map(pass => [pass.satelliteId, pass.startUnixS]), groundOnly.passes.map(pass => [pass.satelliteId, pass.startUnixS]));
  assert.deepEqual(all.footprintEcefM, groundOnly.footprintEcefM);
  for (const pass of all.passes) {
    assert.deepEqual(Object.keys(pass.tracks).sort(), ["ecef", "eci", "groundTrack"]);
    assert.deepEqual(Object.keys(pass.apex).sort(), ["ecef", "eci", "groundTrack"]);
    pass.tracks.groundTrack!.forEach((surface, index) => {
      // The ground track lies on the surface; both altitude trails keep the satellite's
      // geocentric radius, and the inertial path is the Earth-fixed one rotated about +Z.
      assert.ok(Math.abs(ecefToGeodetic(surface).heightM) < 1e-6);
      const radius = magnitude(pass.tracks.ecef![index]!);
      assert.ok(radius > magnitude(surface) + 400_000);
      assert.ok(Math.abs(magnitude(pass.tracks.eci![index]!) - radius) < 1e-6);
      assert.ok(Math.abs(pass.tracks.eci![index]![2]! - pass.tracks.ecef![index]![2]!) < 1e-6);
      const timeUnixS = pass.startUnixS + pass.durationS * index / (PASS_TRACK_SAMPLES - 1);
      assert.ok(elevationAt(input, pass.satelliteId, timeUnixS) >= maskRad - 1e-4);
    });
    assert.deepEqual(pass.tracks.groundTrack, groundOnly.passes.find(other => other.startUnixS === pass.startUnixS && other.satelliteId === pass.satelliteId)!.tracks.groundTrack);
    // The inertial arc is frozen at the pass peak so it stays over the target: it coincides
    // with the Earth-fixed arc there and separates from it by the Earth's rotation either side.
    assert.deepEqual(pass.apex.eci, pass.apex.ecef);
    const separation = (index: number): number => magnitude(subtract(pass.tracks.eci![index]!, pass.tracks.ecef![index]!));
    const apexFraction = (pass.timeOfMaxElevationUnixS - pass.startUnixS) / pass.durationS;
    const nearest = Math.round(apexFraction * (PASS_TRACK_SAMPLES - 1));
    assert.ok(separation(nearest) < separation(0) + 1e-6);
    assert.ok(separation(0) > 0 || nearest === 0);
    assert.ok(separation(PASS_TRACK_SAMPLES - 1) > 0 || nearest === PASS_TRACK_SAMPLES - 1);
  }
  assert.throws(() => analyzeTargetPasses(input, "target", { ...options, tracks: [] }), RangeError);
  assert.throws(() => analyzeTargetPasses(input, "target", { ...options, tracks: ["inertial" as unknown as "eci"] }), RangeError);
});

test("an oversized request is rejected before any sampling work starts", () => {
  const many: Mission = { ...mission(97.6, 1), satellites: Array.from({ length: 400 }, (_, index) => ({ ...mission(97.6, 1).satellites[0]!, id: `sat-${index}` })) };
  assert.throws(() => analyzeTargetPasses(many, "target", { startUnixS: epoch, durationS: 7 * 86400, stepS: 30, tracks: ["groundTrack"] }), /visibility samples/);
  assert.doesNotThrow(() => analyzeTargetPasses(mission(97.6, 1), "target", { startUnixS: epoch, durationS: 3600, stepS: 60, tracks: ["groundTrack"] }));
});

test("the bundled imaging scenario is a 20-satellite constellation with passes over its targets", async () => {
  const { readFile } = await import("node:fs/promises");
  const { parseMission } = await import("../../src/core/scenario/mission.ts");
  const scenario = parseMission(await readFile(new URL("../../examples/leo-imaging-passes.json", import.meta.url), "utf8"));
  assert.equal(scenario.satellites.length, 20);
  assert.equal(new Set(scenario.satellites.map(satellite => satellite.orbit.raanRad)).size, 4);
  for (const satellite of scenario.satellites) {
    assert.equal(satellite.sensors.length, 1);
    assert.equal(satellite.sensors[0]!.geometry.shape, "rectangular");
    assert.ok(Math.abs(satellite.orbit.semiMajorAxisM - WGS84_SEMI_MAJOR_AXIS_M - 500_000) < 1);
  }
  const threeDays = { startUnixS: scenario.epochUnixS, durationS: 3 * 86400, stepS: 60, tracks: ["groundTrack"] as const };
  for (const stationId of ["evanston", "svalbard"]) {
    const analysis = analyzeTargetPasses(scenario, stationId, threeDays);
    assert.ok(analysis.passes.length > 20, `${stationId}: ${analysis.passes.length} passes`);
    assert.ok(analysis.passes.length < 1000);
    assert.ok(analysis.passes.every(pass => pass.maxElevationRad >= scenario.stations.find(station => station.id === stationId)!.position.minimumElevationRad));
    assert.ok(analysis.footprintEcefM.length === 180);
  }
  // Polar orbits reach Svalbard on nearly every revolution, but Evanston only some.
  assert.ok(analyzeTargetPasses(scenario, "svalbard", threeDays).passes.length > analyzeTargetPasses(scenario, "evanston", threeDays).passes.length);
});
