import assert from "node:assert/strict";
import { test } from "node:test";
import { computeLinkBudget, linkBudget } from "../../src/core/network/link-budget.ts";
import { createDefaultMission, parseMission, serializeMission } from "../../src/core/scenario/mission.ts";
import { applyStudyCase, getStudyPath, parseStudyPath, resolveStudyCases, setStudyPath, studyBase, studyCaseBaseline } from "../../src/core/study/study.ts";
import { runStudyToCompletion, studyReportCsv, studyReportText } from "../../src/core/study/study-runner.ts";
import type { Mission } from "../../src/core/types.ts";

const epoch = 946728000;

function study(): Mission {
  const base = createDefaultMission(epoch);
  return {
    ...base,
    satellites: base.satellites.map(item => item.id === "satellite-3" ? { ...item, role: "Imager", notes: "Primary collector." } : item),
    study: { summary: "Does a lower orbit improve revisit?", questions: ["How often is Atlanta seen?"], assumptions: ["Two-body motion."], durationS: 6 * 3600, references: [{ title: "Vallado", url: "https://example.com" }] },
    events: [{ timeOffsetS: 3600, label: "Pass begins", assetId: "satellite-3" }],
    view: { timeRate: 60, follow: "satellite-3", display: { trails: true, linkLengths: false }, tab: "report" },
    cases: [
      { id: "baseline", name: "Baseline" },
      { id: "low", name: "Lower orbit", set: { "satellites[satellite-3].orbit.semiMajorAxisM": 6_900_000 } },
      { id: "alt", name: "Altitude", sweep: { path: "satellites[satellite-4].orbit.semiMajorAxisM", values: [6_900_000, 7_200_000] } },
    ],
    analyses: [
      { id: "contacts", kind: "contacts", satelliteIds: ["satellite-3"], stationIds: ["station-1"], durationS: 3 * 3600 },
      { id: "light", kind: "lighting", cases: ["baseline"] },
      { id: "route", kind: "network", fromId: "satellite-3", toId: "station-1", durationS: 1800, stepS: 300, cases: ["baseline"] },
    ],
  };
}

test("case paths select object keys, array entries by id and by index", () => {
  assert.deepEqual(parseStudyPath("satellites[hub].orbit.semiMajorAxisM"), [{ key: "satellites" }, { id: "hub" }, { key: "orbit" }, { key: "semiMajorAxisM" }]);
  assert.deepEqual(parseStudyPath("stations[2].name"), [{ key: "stations" }, { index: 2 }, { key: "name" }]);
  for (const bad of ["", ".a", "a.", "a..b", "[x]", "a[x", "version", "cases[0].name"]) assert.throws(() => parseStudyPath(bad), bad);
  const value = { list: [{ id: "a", n: 1 }, { id: "b", n: 2 }] };
  const next = setStudyPath(value, "list[b].n", 5) as typeof value;
  assert.equal(next.list[1]!.n, 5);
  assert.equal(value.list[1]!.n, 2, "the input is not changed");
  assert.equal(getStudyPath(next, "list[1].n"), 5);
  assert.throws(() => setStudyPath(value, "list[c].n", 1), /no entry c/);
  assert.throws(() => setStudyPath(value, "missing.n", 1), /no missing/);
});

test("sweeps expand into one case per value", () => {
  const cases = resolveStudyCases(study().cases);
  assert.deepEqual(cases.map(item => item.id), ["baseline", "low", "alt.1", "alt.2"]);
  assert.match(cases[3]!.name, /semiMajorAxisM = 7200000/);
});

test("a study round-trips through the scenario file and each case applies", () => {
  const mission = parseMission(serializeMission(study()));
  assert.equal(mission.study?.questions?.[0], "How often is Atlanta seen?");
  assert.equal(mission.satellites.find(item => item.id === "satellite-3")?.role, "Imager");
  assert.equal(mission.view?.follow, "satellite-3");
  assert.equal(mission.events?.length, 1);
  const low = resolveStudyCases(mission.cases).find(item => item.id === "low")!;
  const applied = applyStudyCase(mission, low);
  assert.equal(applied.satellites.find(item => item.id === "satellite-3")?.orbit.semiMajorAxisM, 6_900_000);
  // Undoing a case restores the values it replaced.
  const baseline = studyCaseBaseline(mission, low);
  const restored = studyBase({ ...applied, activeCase: "low" }, baseline);
  assert.equal(restored.satellites.find(item => item.id === "satellite-3")?.orbit.semiMajorAxisM, 7_000_000);
  assert.equal(restored.activeCase, undefined);
});

test("study fields are validated, including every case's scenario", () => {
  const bad = (patch: Partial<Mission>): void => { assert.throws(() => parseMission(JSON.stringify({ ...study(), ...patch }))); };
  bad({ cases: [{ id: "x", name: "Below Earth", set: { "satellites[satellite-3].orbit.semiMajorAxisM": 6_000_000 } }] });
  bad({ cases: [{ id: "x", name: "Unknown", set: { "satellites[nope].name": "y" } }] });
  bad({ view: { follow: "nobody" } });
  bad({ view: { display: { sparkles: true } as never } });
  bad({ events: [{ timeOffsetS: 0, label: "x", assetId: "nobody" }] });
  bad({ analyses: [{ id: "a", kind: "contacts", satelliteIds: ["nobody"] }] });
  bad({ analyses: [{ id: "a", kind: "controlLoop" }] });
  bad({ analyses: [{ id: "a", kind: "lighting", cases: ["nope"] }] });
  bad({ activeCase: "nope" });
  bad({ study: { references: [{ title: "x", url: "javascript:alert(1)" }] } });
});

test("the runner runs each analysis for its cases and reports across them", () => {
  const run = runStudyToCompletion(parseMission(serializeMission(study())));
  assert.deepEqual(run.results.map(result => `${result.analysisId}/${result.caseId}`), [
    "contacts/baseline", "contacts/low", "contacts/alt.1", "contacts/alt.2", "light/baseline", "route/baseline",
  ]);
  for (const result of run.results) assert.equal(result.error, undefined, `${result.analysisId}: ${result.error}`);
  const contacts = run.results[0]!;
  assert.equal(contacts.table.rows.length, 1);
  assert.equal(contacts.table.headers[2], "Passes");
  const light = run.results.find(result => result.analysisId === "light")!;
  assert.equal(light.table.rows.length, 3);
  const text = studyReportText(study(), run);
  assert.match(text, /Does a lower orbit improve revisit\?/);
  assert.match(text, /Ground contacts/);
  assert.match(text, /Lower orbit/);
  assert.match(studyReportCsv(run), /^analysis_id,case_id,case_name,kind,metric,value\ncontacts,baseline,Baseline,contacts,Passes,/);
});

test("an analysis that fails reports its error and the run continues", () => {
  const { cases: _cases, ...plain } = study();
  const mission: Mission = { ...plain, analyses: [{ id: "big", kind: "contacts" as const, durationS: 8 * 86400 }, { id: "light", kind: "lighting" as const }] };
  const run = runStudyToCompletion(mission);
  assert.equal(run.results.length, 2);
  assert.match(run.results[0]!.error ?? "", /7-day limit/);
  assert.equal(run.results[1]!.error, undefined);
});

test("link budget: free-space loss and margin follow the textbook formulas", () => {
  // 2 GHz over 1000 km: FSPL = 20·log10(4π·1e6·2e9/c) ≈ 158.46 dB.
  const rf = { frequencyHz: 2e9, transmitPowerW: 10, antennaGainDbi: 10, systemNoiseTemperatureK: 500, dataRateBps: 1e6, requiredEbN0Db: 5 };
  const budget = computeLinkBudget(rf, { antennaGainDbi: 20, systemNoiseTemperatureK: 500 }, 1_000_000);
  assert.ok(Math.abs(budget.freeSpaceLossDb - 158.46) < 0.01);
  // C/N0 = 10 + 10 − 158.46 + 20 − 26.99 + 228.6 = 83.15 dB-Hz; Eb/N0 = 23.15 dB.
  assert.ok(Math.abs(budget.carrierToNoiseDbHz - 83.15) < 0.02);
  assert.ok(Math.abs(budget.marginDb - 18.15) < 0.02);
  assert.ok(Math.abs(10 * Math.log10(budget.maxDataRateBps) - 78.15) < 0.02);
});

test("link budget: each end brings its own antenna and the weaker direction counts", () => {
  const base = createDefaultMission(epoch);
  const rf = { frequencyHz: 2e9, transmitPowerW: 10, antennaGainDbi: 10, systemNoiseTemperatureK: 500, dataRateBps: 1e6, requiredEbN0Db: 5 };
  const mission = { ...base, groups: base.groups.map(group => ({ ...group, network: { ...group.network!, rf } })) };
  // Satellite to a site with no radio: the site is taken to match the satellite (10 dBi, 500 K): 8.15 dB.
  assert.ok(Math.abs(linkBudget(mission, "satellite-3", "station-1", 1_000_000)!.marginDb - 8.15) < 0.02);
  assert.equal(linkBudget(base, "satellite-3", "station-1", 1_000_000), null);
  // A 34 m dish (68 dBi, 30 K) adds 58 dB of gain and 12.2 dB from noise; the site never transmits.
  const dish = parseMission(serializeMission({ ...mission, stations: mission.stations.map(item => item.id === "station-1" ? { ...item, rf: { antennaGainDbi: 68, systemNoiseTemperatureK: 30 } } : item) }));
  const down = linkBudget(dish, "station-1", "satellite-3", 1_000_000)!;
  assert.equal(down.fromId, "satellite-3");
  assert.ok(Math.abs(down.marginDb - (8.15 + 58 + 10 * Math.log10(500 / 30))) < 0.02);
  // Two satellites with different radios: the weaker transmitter sets the link.
  const weak = { ...rf, transmitPowerW: 1 };
  const split = { ...mission, groups: [...mission.groups, { id: "g2", name: "Weak", color: "#ffffff", network: { ...mission.groups[0]!.network!, rf: weak } }],
    satellites: mission.satellites.map(item => item.id === "satellite-4" ? { ...item, groupId: "g2" } : item) };
  const link = linkBudget(split, "satellite-3", "satellite-4", 1_000_000)!;
  assert.equal(link.fromId, "satellite-4");
  assert.ok(Math.abs(link.marginDb - (8.15 - 10)) < 0.02);
  assert.throws(() => parseMission(JSON.stringify({ ...mission, groups: mission.groups.map(group => ({ ...group, network: { ...group.network, rf: { ...rf, frequencyHz: -1 } } })) })));
});
