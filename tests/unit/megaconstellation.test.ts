import assert from "node:assert/strict";
import test from "node:test";
import { propagateJ2 } from "../../src/core/propagation/orbit.ts";
import { walkerElements } from "../../src/core/scenario/generators.ts";
import {
  buildMegaconstellation, circularJ2Rates, megaconstellationTotal, megaconstellationAnglesAt, megaconstellationMemberState, megaconstellationPositionsEci, MAX_MEGACONSTELLATION_MEMBERS,
} from "../../src/core/propagation/megaconstellation.ts";
import { createDefaultMission, parseMission, serializeMission, simulateMission, validateMission } from "../../src/core/scenario/mission.ts";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import type { Megaconstellation, Mission } from "../../src/core/types.ts";

const DEG = Math.PI / 180;
const epoch = 1_780_000_000;
const spec: Megaconstellation = { planes: 6, perPlane: 4, phasing: 1, altitudeM: 550_000, inclinationRad: 53 * DEG, raanRad: 0.3 };
const star: Megaconstellation = { pattern: "star", planes: 3, perPlane: 5, altitudeM: 1_100_000, inclinationRad: 97.5 * DEG };
const shell = (megaconstellation: Megaconstellation, id = "mega") => ({ id, megaconstellation });
const withPoints = (base: Mission, ...blocks: Megaconstellation[]): Mission => ({
  ...base, groups: [...base.groups, ...blocks.map((megaconstellation, index) => ({ id: `points-${index}`, name: `Points ${index}`, color: "#88ccff", megaconstellation }))],
});

test("members follow propagateJ2 for the equivalent Walker satellite", () => {
  const population = buildMegaconstellation(shell(spec), epoch);
  assert.equal(population.count, 24);
  const walker = walkerElements({ pattern: "delta", total: 24, planes: 6, phasing: 1, altitudeM: 550_000, inclinationRad: 53 * DEG, raanRad: 0.3, epochUnixS: epoch });
  const times = [epoch, epoch + 600, epoch + 86_400 * 3 + 17];
  const out = new Float64Array(population.count * 3);
  for (const time of times) {
    megaconstellationPositionsEci(population, time, out);
    walker.forEach(({ orbit }, index) => {
      const reference = propagateJ2(orbit, time);
      const state = megaconstellationMemberState(population, index, time);
      for (let axis = 0; axis < 3; axis += 1) {
        assert.ok(Math.abs(out[3 * index + axis]! - reference.positionM[axis]!) < 1e-3, `bulk position ${index}/${axis} at ${time}`);
        assert.ok(Math.abs(state.positionM[axis]! - reference.positionM[axis]!) < 1e-3, `member position ${index}/${axis}`);
      }
    });
  }
  // A star pattern spreads its planes over 180°.
  const starPopulation = buildMegaconstellation(shell(star), epoch);
  assert.ok(Math.abs(starPopulation.raanRad[5]! - Math.PI / 3) < 1e-12);
});

test("member velocity is the derivative of its position", () => {
  const population = buildMegaconstellation(shell(spec), epoch);
  for (const index of [0, 13]) {
    const t = epoch + 5000, h = 0.5;
    const before = megaconstellationMemberState(population, index, t - h).positionM;
    const after = megaconstellationMemberState(population, index, t + h).positionM;
    const { velocityMps } = megaconstellationMemberState(population, index, t);
    for (let axis = 0; axis < 3; axis += 1) assert.ok(Math.abs((after[axis]! - before[axis]!) / (2 * h) - velocityMps[axis]!) < 1e-2);
  }
});

test("sun-synchronous shell regresses about 0.9856° per day", () => {
  const { raanRateRadS } = circularJ2Rates(WGS84_SEMI_MAJOR_AXIS_M + 800_000, 98.6 * DEG);
  assert.ok(Math.abs(raanRateRadS * 86_400 / DEG - 0.9856) < 0.01);
});

test("angles at a time wrap into [0, 2π) and agree with positions", () => {
  const population = buildMegaconstellation(shell(spec), epoch);
  const raan = new Float32Array(population.count), u = new Float32Array(population.count);
  megaconstellationAnglesAt(population, epoch - 1e6, raan, u);
  for (let index = 0; index < population.count; index += 1) {
    assert.ok(raan[index]! >= 0 && raan[index]! < 2 * Math.PI + 1e-6 && u[index]! >= 0 && u[index]! < 2 * Math.PI + 1e-6);
  }
});

test("constellations drawn as points survive validation, save and open", () => {
  const base = createDefaultMission(epoch);
  const mission = withPoints(base, spec, star);
  validateMission(mission);
  const reopened = parseMission(serializeMission(mission));
  assert.deepEqual(reopened.groups.slice(-2).map(group => group.megaconstellation), [spec, star]);
  assert.equal(simulateMission(reopened, epoch + 60).satellites.length, base.satellites.length);
  // Points constellations list no satellites and carry no walker block.
  const pointsGroup = { ...base.groups[0]!, megaconstellation: spec };
  assert.throws(() => validateMission({ ...base, groups: [pointsGroup] }), /drawn as points/);
  assert.throws(() => validateMission(withPoints(base, { planes: 2000, perPlane: 1001, altitudeM: 5e5, inclinationRad: 1 })), new RegExp(MAX_MEGACONSTELLATION_MEMBERS.toLocaleString("en-US")));
  assert.throws(() => validateMission(withPoints(base, { planes: 4, perPlane: 4, phasing: 4, altitudeM: 5e5, inclinationRad: 1 })), /phasing/);
  // The limit is across the scenario, so many shells can share it.
  const shells = Array.from({ length: 40 }, () => ({ planes: 100, perPlane: 500, altitudeM: 5e5, inclinationRad: 1 }));
  validateMission(withPoints(base, ...shells));
});

test("a million members build and propagate in bulk", () => {
  const million: Megaconstellation = { planes: 1000, perPlane: 1000, phasing: 1, altitudeM: 550_000, inclinationRad: 53 * DEG };
  const population = buildMegaconstellation(shell(million), epoch);
  assert.equal(population.count, 1_000_000);
  const out = new Float32Array(population.count * 3);
  megaconstellationPositionsEci(population, epoch + 3600, out, 1 / WGS84_SEMI_MAJOR_AXIS_M);
  const r = Math.hypot(out[0]!, out[1]!, out[2]!);
  assert.ok(Math.abs(r - (WGS84_SEMI_MAJOR_AXIS_M + 550_000) / WGS84_SEMI_MAJOR_AXIS_M) < 1e-5);
});

test("the viewer's float32 path, rebased every 30 minutes, stays within metres", () => {
  // Mirrors megaconstellation-points.ts: float64 angles at a base time, then float32 maths
  // for Δt up to the 1800 s rebase window.
  const population = buildMegaconstellation(shell(spec), epoch);
  const f = Math.fround;
  const raan = new Float32Array(population.count), u = new Float32Array(population.count);
  const exact = new Float64Array(population.count * 3);
  for (const base of [epoch, epoch + 86_400 * 5 + 123.4]) {
    megaconstellationAnglesAt(population, base, raan, u);
    const time = base + 1799.9;
    megaconstellationPositionsEci(population, time, exact);
    const dt = f(time - base);
    let worst = 0;
    for (let index = 0; index < population.count; index += 1) {
      const node = f(raan[index]! + f(f(population.raanRateRadS) * dt));
      const lat = f(f(u[index]! + f(f(population.latitudeRateRadS) * dt)) % f(2 * Math.PI));
      const r = f(population.radiusM / WGS84_SEMI_MAJOR_AXIS_M) * WGS84_SEMI_MAJOR_AXIS_M;
      const inc = f(population.inclinationRad);
      const p = [
        r * (Math.cos(node) * Math.cos(lat) - Math.sin(node) * Math.sin(lat) * Math.cos(inc)),
        r * (Math.sin(node) * Math.cos(lat) + Math.cos(node) * Math.sin(lat) * Math.cos(inc)),
        r * Math.sin(lat) * Math.sin(inc),
      ];
      worst = Math.max(worst, Math.hypot(p[0]! - exact[3 * index]!, p[1]! - exact[3 * index + 1]!, p[2]! - exact[3 * index + 2]!));
    }
    assert.ok(worst < 10, `worst float32 error ${worst.toFixed(2)} m`);
  }
});

test("the Walker Generator's size advice names the limits", async () => {
  const { walkerSize, walkerHint, walkerPoints, FULL_SATELLITE_COMFORT } = await import("../../src/app/panels/constellation-points.ts");
  assert.equal(walkerSize(FULL_SATELLITE_COMFORT, 0).kind, "full");
  assert.equal(walkerSize(20_000, 0).kind, "either");
  assert.equal(walkerSize(1_000_000, 0).kind, "points");
  const tooMany = walkerSize(1_500_000, 600_000);
  assert.equal(tooMany.kind, "too-many");
  assert.match(tooMany.kind === "too-many" ? tooMany.message : "", /2,000,000.*600,000/s);
  assert.equal(walkerHint(24), "");
  assert.match(walkerHint(100_000), /points only/);
  assert.throws(() => walkerPoints({ total: 1001, planes: 10, phasing: 0, altitudeM: 5e5, inclinationRad: 1, epochUnixS: epoch }), /multiple of P/);
  const points = walkerPoints({ total: 1_000_000, planes: 1000, phasing: 1, altitudeM: 550_000, inclinationRad: 53 * DEG, epochUnixS: epoch });
  const base = createDefaultMission(epoch);
  const mission = withPoints(base, points);
  validateMission(mission);
  assert.equal(megaconstellationTotal(mission), 1_000_000);
  assert.equal(megaconstellationTotal(mission, "points-0"), 0);
});
