import assert from "node:assert/strict";
import test from "node:test";
import { DEG_TO_RAD, EARTH_MU_M3_S2 } from "../../src/core/constants.ts";
import { argumentOfLatitudeAt, constellationPlanes, relayoutOrbit, snapPhasing, snapSpacing } from "../../src/core/propagation/constellation-layout.ts";
import { walkerElements } from "../../src/core/scenario/generators.ts";

const epoch = 1_700_000_000;
const walker = (total: number, planes: number, phasing: number) => walkerElements({ pattern: "delta", total, planes, phasing, altitudeM: 550_000, inclinationRad: 53 * DEG_TO_RAD, raanRad: 0.4, epochUnixS: epoch })
  .map(({ orbit }, index) => ({ id: `m${index}`, orbit }));
const wrap = (a: number): number => ((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);

test("constellationPlanes finds a Walker pattern's planes, with plane 0 holding the reference", () => {
  const members = walker(24, 6, 2);
  const layout = constellationPlanes(members, "m9", EARTH_MU_M3_S2)!;
  assert.equal(layout.planes.length, 6);
  assert.equal(layout.perPlane, 4);
  assert.equal(layout.planeOf.m9, 0);
  // Planes run eastward from the reference's: m9 is in Walker plane 2, so plane 1 is Walker plane 3.
  for (const id of ["m12", "m13", "m14", "m15"]) assert.equal(layout.planeOf[id], 1);
  // The lead of plane 1 is ahead of the reference by the Walker phase step F·360/T = 30°.
  const lead = members.find(member => member.id === layout.leadId)!;
  const ref = members.find(member => member.id === "m9")!;
  const ahead = wrap(argumentOfLatitudeAt(lead.orbit, epoch, EARTH_MU_M3_S2) - argumentOfLatitudeAt(ref.orbit, epoch, EARTH_MU_M3_S2));
  assert.ok(Math.abs(ahead - 30 * DEG_TO_RAD) < 1e-9, `${ahead / DEG_TO_RAD}°`);
});

test("relayout by plane number respreads and rephases a Walker pattern exactly", () => {
  const from = walker(24, 6, 2);
  const to = walker(24, 6, 3);
  const layout = constellationPlanes(from, "m0", EARTH_MU_M3_S2)!;
  // One more F unit: 15° per plane, and the spread stays 60°.
  const moved = from.map(member => ({ id: member.id, orbit: relayoutOrbit(member.orbit, layout.planeOf[member.id]!, 0, 15 * DEG_TO_RAD) }));
  moved.forEach((member, index) => {
    assert.ok(Math.abs(wrap(member.orbit.meanAnomalyRad - to[index]!.orbit.meanAnomalyRad + 1e-12) - 1e-12) < 1e-9, member.id);
    assert.ok(Math.abs(member.orbit.raanRad - to[index]!.orbit.raanRad) < 1e-12);
  });
});

test("snapping lands on Walker F units and even spreads, unless free", () => {
  assert.deepEqual(snapPhasing(31 * DEG_TO_RAD, 24, 6, 4, false), { phaseRad: 30 * DEG_TO_RAD, phasing: 2 });
  assert.equal(snapPhasing(31 * DEG_TO_RAD, 24, 6, 4, true).phasing, null);
  assert.equal(snapSpacing(59.2 * DEG_TO_RAD, 6, false).pattern, "delta");
  assert.equal(snapSpacing(30.5 * DEG_TO_RAD, 6, false).pattern, "star");
  assert.equal(snapSpacing(45 * DEG_TO_RAD, 6, false).pattern, null);
  assert.equal(constellationPlanes(walker(8, 1, 0), "m0", EARTH_MU_M3_S2), null);
});
