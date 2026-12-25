import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { sightOf } from "../../src/app/imaging/sight.ts";
import { eciVectorToEcef } from "../../src/core/frames/frames.ts";
import { sensorSight, sightGround, widerSight } from "../../src/core/imaging/sensor-view.ts";
import { type EarthMap, renderSpaceView, spaceLook } from "../../src/core/imaging/space-view.ts";
import { propagateSatellite } from "../../src/core/propagation/orbit.ts";
import { sensorFootprint } from "../../src/core/sensors/sensors.ts";
import type { Mission, SensorGeometry } from "../../src/core/types.ts";

const DEG = Math.PI / 180, example = JSON.parse(readFileSync(new URL("../../examples/leo-imaging-passes.json", import.meta.url), "utf8")) as Mission;
/** A satellite 500 km up over Europe by day, its sensor pointed off to the side. */
function pointed(geometry: SensorGeometry, offNadirDeg: number, azimuthDeg = 270) {
  const mission = structuredClone(example), satellite = mission.satellites.find(item => item.name === "Imaging-20 2.2")!, sensor = { ...satellite.sensors[0]!, geometry, pointing: { mode: "custom" as const, offNadirRad: offNadirDeg * DEG, azimuthRad: azimuthDeg * DEG } };
  (satellite as { sensors: unknown }).sensors = [sensor];
  return { mission, satellite, sensor, time: mission.epochUnixS + 29_160 };
}
const cone = (deg: number): SensorGeometry => ({ shape: "cone", halfAngleRad: deg * DEG });
const lens = { settings: {}, sun: undefined, stretch: true, nightGain: true, fit: true, northUp: false }, map = { kind: "map" as const, seed: 1 };
const see = (at: ReturnType<typeof pointed>, over = {}, time = at.time) => sightOf(at.mission, { mode: "optical", satelliteId: at.satellite.id, satelliteName: "", targetId: `imaging:boresight:${at.sensor.id}`, targetName: "", place: "", sizeM: 800, sensorFov: true }, { ...lens, ...over }, map, time);

test("the edges of a sensor's sight fall on its footprint, however far it leans and whatever its shape", () => {
  for (const [geometry, off, azimuth] of [[cone(0.3), 62, 270], [cone(2), 62, 270], [cone(1), 30, 200], [{ shape: "rectangular", alongTrackHalfAngleRad: 1.5 * DEG, crossTrackHalfAngleRad: 5 * DEG }, 55, 250]] as const) {
    const { mission, satellite, sensor, time } = pointed(geometry, off, azimuth), sight = sensorSight(mission, satellite.id, sensor.id, time)!;
    const edge = sensorFootprint(sensor, propagateSatellite(satellite, time), 96).map(point => eciVectorToEcef(point!, time));
    assert.equal(sight.outline[0]!.length, edge.length);
    sight.outline[0]!.forEach(([x, y], k) => {
      const ground = sightGround(sight, x, y)!.pointEcefM, off = Math.hypot(...ground.map((value, axis) => value - edge[k]![axis]!));
      assert.ok(off < 1, `${geometry.shape}: ${off} m from the footprint`);
      assert.ok(Math.abs(x) <= 1 + 1e-9 && Math.abs(y) <= 1 + 1e-9);
    });
    assert.ok(Math.max(...sight.outline[0]!.map(([x]) => x)) > 0.999 && Math.max(...sight.outline[0]!.map(([, y]) => y)) > 0.999, "the picture is no larger than the sensor's view");
  }
});

test("a very wide sensor's picture has the whole Earth in it, sky all round", () => {
  const { mission, satellite, sensor, time } = pointed(cone(85), 0), sight = sensorSight(mission, satellite.id, sensor.id, time)!;
  assert.ok(sightGround(sight, 0, 0) !== null);
  for (const [x, y] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) assert.equal(sightGround(sight, x, y), null);
});

test("up in a slanted sight is farther off, and a wider picture keeps the sensor's edges", () => {
  const { mission, satellite, sensor, time } = pointed(cone(2), 62), sight = sensorSight(mission, satellite.id, sensor.id, time)!;
  assert.ok(sightGround(sight, 0, 0.9)!.rangeM > sightGround(sight, 0, -0.9)!.rangeM + 100_000);
  const wide = widerSight(sight, 2 * sight.halfWide, 4 * sight.halfTall), [x, y] = sight.outline[0]![10]!, [u, v] = wide.outline[0]![10]!;
  const a = sightGround(sight, x, y)!, b = sightGround(wide, u, v)!;
  assert.ok(Math.abs(a.rangeM - b.rangeM) < 0.01);
});

test("a sensor's own view is drawn when its ground is more than can be built", () => {
  const narrow = see(pointed(cone(1), 62))!;
  assert.ok(narrow.sight.aimed && Math.abs(narrow.sight.halfWide / Math.tan(DEG) - 1) < 1e-6);
  assert.equal(see(pointed(cone(0.02), 62)), null, "half a kilometre across is built");
  assert.equal(see(pointed(cone(2), 5)), null, "nearly straight down by day is a north-up photo");
  assert.equal(see(pointed(cone(1), 62), { northUp: true }), null, "and so is any, if asked for");
  const past = see(pointed(cone(3), 69.5))!;
  assert.ok(!past.sight.aimed && sightGround(past.sight, 0, 0) === null && sightGround(past.sight, 0, -1) !== null, "past the horizon there is still ground below");
  assert.equal(see(pointed(cone(1), 100)), null, "and off the Earth altogether, only sky");
});

test("the processor draws the same sight: ground below the horizon, sky above", () => {
  const { mission, satellite, sensor, time } = pointed(cone(3), 67), sight = sensorSight(mission, satellite.id, sensor.id, time)!;
  const flat = (level: number): EarthMap => ({ data: new Uint8ClampedArray(360 * 180 * 4).fill(level), width: 360, height: 180 });
  const wide = 60, high = 40, rgba = renderSpaceView({ ...spaceLook(mission, satellite.id, sensor.id, time), sight }, { day: flat(200), night: flat(200) }, wide, high);
  assert.equal(rgba.length, wide * high * 4);
  let agree = 0;
  for (let row = 0; row < high; row += 1) if ((rgba[(row * wide + 30) * 4 + 1]! > 60) === (sightGround(sight, 0, 1 - 2 * (row + 0.5) / high) !== null)) agree += 1;
  // The air glows some way up from the horizon.
  assert.ok(agree >= high - 5, `${agree} of ${high} rows`);
});
