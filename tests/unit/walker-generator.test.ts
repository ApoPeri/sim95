import assert from "node:assert/strict";
import test from "node:test";
import { parseMission, serializeMission, validateMission } from "../../src/core/scenario/mission.ts";
import { generateWalker } from "../../src/core/propagation/constellations.ts";
import { compactGenerated, walkerMembers } from "../../src/core/scenario/generators.ts";
import { applyStudyCase, resolveStudyCases, studyBase, studyCaseBaseline } from "../../src/core/study/study.ts";
import { runStudyToCompletion } from "../../src/core/study/study-runner.ts";
import type { Mission } from "../../src/core/types.ts";

const epoch = 1_780_000_000;
const DEG = Math.PI / 180;

function file(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1, name: "Walker study", epochUnixS: epoch,
    groups: [{
      id: "imagers", name: "Imager", color: "#33aaff",
      walker: {
        total: 6, planes: 3, phasing: 1, altitudeM: 550_000, inclinationRad: 53 * DEG,
        member: { sensors: [{ id: "cam", name: "Camera", geometry: { shape: "cone", halfAngleRad: 30 * DEG }, pointing: { mode: "nadir" } }] },
      },
    }],
    satellites: [],
    stations: [{ id: "evanston", name: "Evanston", position: { latitudeRad: 42.05 * DEG, longitudeRad: -87.68 * DEG, heightM: 0, minimumElevationRad: 10 * DEG } }],
    ...extra,
  };
}

test("a walker block generates its members on load, with the Walker geometry and template", () => {
  const mission = parseMission(JSON.stringify(file()));
  assert.deepEqual(mission.satellites.map(item => item.id), ["imagers-sat-1", "imagers-sat-2", "imagers-sat-3", "imagers-sat-4", "imagers-sat-5", "imagers-sat-6"]);
  // The same orbits as the design panel's generator.
  const reference = generateWalker({ id: "imagers", name: "Imager", color: "#33aaff", pattern: "delta", total: 6, planes: 3, phasing: 1, altitudeM: 550_000, inclinationRad: 53 * DEG, raanRad: 0, epochUnixS: epoch });
  assert.deepEqual(mission.satellites.map(item => item.orbit), reference.satellites.map(item => item.orbit));
  assert.equal(mission.satellites[3]!.name, "Imager 2.2");
  assert.deepEqual(mission.satellites.map(item => item.sensors[0]!.id), mission.satellites.map(item => `${item.id}-cam`));
  assert.ok(mission.satellites.every(item => item.color === "#33aaff" && item.groupId === "imagers"));
});

test("saving leaves generated members out, and keeps them once one is edited", () => {
  const mission = parseMission(JSON.stringify(file()));
  const saved = JSON.parse(serializeMission(mission)) as Mission;
  assert.equal(saved.satellites.length, 0);
  assert.equal(saved.groups[0]!.walker!.total, 6);
  assert.deepEqual(parseMission(JSON.stringify(saved)), mission);

  const edited: Mission = { ...mission, satellites: mission.satellites.map((item, index) => index === 2 ? { ...item, color: "#ff0000" } : item) };
  const kept = JSON.parse(serializeMission(edited)) as Mission;
  assert.equal(kept.satellites.length, 6);
  assert.equal(parseMission(JSON.stringify(kept)).satellites[2]!.color, "#ff0000");
});

test("members that do not match the walker block are rejected with a clear message", () => {
  const mission = parseMission(JSON.stringify(file()));
  const missing: Mission = { ...mission, satellites: mission.satellites.slice(0, 5) };
  assert.throws(() => validateMission(missing), /makes 6 satellites .* but the constellation has 5/);
  assert.throws(() => parseMission(JSON.stringify(file({ groups: [{ id: "imagers", name: "Imager", color: "#33aaff", walker: { total: 7, planes: 3, altitudeM: 550_000, inclinationRad: 1 } }] }))), /imagers walker.*multiple of planes/);
  assert.throws(() => parseMission(JSON.stringify(file({ groups: [{ id: "imagers", name: "Imager", color: "#33aaff", walker: { planes: 3, altitudeM: 550_000, inclinationRad: 1 } }] }))), /walker/);
});

test("a case that sweeps walker.total adds satellites, and undoing the case removes them", () => {
  const text = JSON.stringify(file({
    cases: [{ id: "size", name: "Constellation size", sweep: { path: "groups[imagers].walker.total", values: [3, 12, 24] } }],
  }));
  const base = parseMission(text);
  const cases = resolveStudyCases(base.cases);
  assert.deepEqual(cases.map(item => applyStudyCase(base, item).satellites.length), [3, 12, 24]);
  const big = cases[2]!;
  const variant = applyStudyCase(base, big);
  validateMission(variant);
  assert.equal(variant.satellites.at(-1)!.id, "imagers-sat-24");
  // studyBase puts back the six base members.
  assert.deepEqual(studyBase({ ...variant, activeCase: big.id }, studyCaseBaseline(base, big)).satellites, base.satellites);
  // Saved with a case active, the file still holds only the generator.
  assert.equal((JSON.parse(serializeMission({ ...variant, activeCase: big.id })) as Mission).satellites.length, 0);
});

test("a case can resize a constellation and adjust one of its new members", () => {
  const base = parseMission(JSON.stringify(file({
    cases: [{ id: "big", name: "Twelve", set: { "groups[imagers].walker.total": 12, "satellites[imagers-sat-12].color": "#00ff00" } }],
  })));
  const variant = applyStudyCase(base, resolveStudyCases(base.cases)[0]!);
  assert.equal(variant.satellites.length, 12);
  assert.equal(variant.satellites[11]!.color, "#00ff00");
});

test("an invalid swept size is reported against its case", () => {
  assert.throws(() => parseMission(JSON.stringify(file({
    cases: [{ id: "odd", name: "Odd", set: { "groups[imagers].walker.total": 7 } }],
  }))), /case odd.*multiple of planes/);
});

test("analyses can name the constellation, so they follow its size across cases", () => {
  const mission = parseMission(JSON.stringify(file({
    study: { durationS: 6 * 3600 },
    cases: [{ id: "size", name: "Size", sweep: { path: "groups[imagers].walker.total", values: [3, 12] } }],
    analyses: [
      { id: "passes", kind: "contacts", satelliteIds: ["imagers"], stationIds: ["evanston"], stepS: 60 },
      { id: "looks", kind: "sensorContacts", observerIds: ["imagers"], targetIds: ["evanston"], stepS: 60 },
    ],
  })));
  const run = runStudyToCompletion(mission);
  const rows = (analysisId: string, caseId: string) => run.results.find(item => item.analysisId === analysisId && item.caseId === caseId)!;
  for (const id of ["passes", "looks"]) for (const caseId of ["size.1", "size.2"]) assert.equal(rows(id, caseId).error, undefined, `${id} ${caseId}`);
  assert.equal(rows("passes", "size.1").table.rows.length, 3);
  assert.equal(rows("passes", "size.2").table.rows.length, 12);
});

test("compactGenerated leaves plain constellations alone", () => {
  const mission = parseMission(JSON.stringify(file()));
  const plain: Mission = { ...mission, groups: [{ ...mission.groups[0]!, walker: undefined as never }] };
  const { walker: _w, ...group } = plain.groups[0]!;
  const noWalker = { ...plain, groups: [group] };
  assert.equal(compactGenerated(noWalker).satellites.length, 6);
  assert.equal(walkerMembers(group, epoch).length, 0);
});

test("a stagger moves the chosen slots of every other plane ahead, and survives a save", () => {
  const staggered = (stagger: unknown) => file({ groups: [{ id: "rings", name: "Rings", color: "#33aaff", walker: { total: 8, planes: 4, phasing: 0, altitudeM: 550_000, inclinationRad: 70 * DEG, stagger } }] });
  const plain = parseMission(JSON.stringify(staggered(undefined)));
  const ring = parseMission(JSON.stringify(staggered({ phaseRad: 15 * DEG, slots: [1] })));
  const shift = ring.satellites.map((item, k) => ((item.orbit.meanAnomalyRad - plain.satellites[k]!.orbit.meanAnomalyRad) / DEG + 360) % 360);
  // Planes 2 and 4 (members 3 and 7) move their slot 1; slot 2 and planes 1 and 3 stay.
  assert.deepEqual(shift.map(value => Math.round(value * 1e6) / 1e6), [0, 0, 15, 0, 0, 0, 15, 0]);
  const planes = parseMission(JSON.stringify(staggered({ phaseRad: -10 * DEG })));
  const planeShift = planes.satellites.map((item, k) => Math.round(((item.orbit.meanAnomalyRad - plain.satellites[k]!.orbit.meanAnomalyRad) / DEG + 360) % 360));
  assert.deepEqual(planeShift, [0, 0, 350, 350, 0, 0, 350, 350]);
  const turned = parseMission(JSON.stringify(staggered({ raanRad: 18 * DEG })));
  assert.deepEqual(turned.satellites.map(item => Math.round(item.orbit.raanRad / DEG)), [0, 0, 108, 108, 180, 180, 288, 288]);
  assert.deepEqual(turned.satellites.map(item => item.orbit.meanAnomalyRad), plain.satellites.map(item => item.orbit.meanAnomalyRad));
  const saved = JSON.parse(serializeMission(ring)) as { satellites: unknown[]; groups: { walker: { stagger: unknown } }[] };
  assert.equal(saved.satellites.length, 0);
  assert.deepEqual(saved.groups[0]!.walker.stagger, { phaseRad: 15 * DEG, slots: [1] });
  assert.throws(() => parseMission(JSON.stringify(staggered({ phaseRad: 15 * DEG, slots: [3] }))), /slot numbers from 1 to 2/);
  assert.throws(() => parseMission(JSON.stringify(staggered({ phaseRad: 4 }))), /phaseRad/);
});
