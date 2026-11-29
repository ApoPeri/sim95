import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { findSmallSensors, nadirFootprintWidthM } from "../../src/core/access/small-sensors.ts";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { parseMission } from "../../src/core/index.ts";
import { createDefaultMission } from "../../src/core/scenario/mission.ts";

const deg = Math.PI / 180;
const R = WGS84_SEMI_MAJOR_AXIS_M;

test("a nadir footprint is about 2·h·tan(half-angle) when narrow, and stops at the horizon when wide", () => {
  const width = nadirFootprintWidthM(1.5 * deg, R + 500e3);
  assert.ok(Math.abs(width - 2 * 500e3 * Math.tan(1.5 * deg)) / width < 0.01, `${width / 1e3} km`);
  // Wider than the Earth seen from there: the visible cap, out to the horizon.
  const horizon = 2 * R * Math.acos(R / (R + 500e3));
  assert.ok(Math.abs(nadirFootprintWidthM(80 * deg, R + 500e3) - horizon) < 1);
  assert.ok(nadirFootprintWidthM(20 * deg, R + 500e3) < horizon);
});

test("the imaging example's narrow imagers are found at the panel's defaults; wide sensors are not", async () => {
  const imaging = parseMission(await readFile(new URL("../../examples/leo-imaging-passes.json", import.meta.url), "utf8"));
  const findings = findSmallSensors(imaging, 60, 3 * deg);
  assert.equal(findings.length, imaging.satellites.length);
  for (const finding of findings) {
    // A 3° by 24° imager at 500 km: about 26 km along track and 213 km across.
    assert.ok(Math.abs(finding.alongTrackKm - 26.2) < 1 && Math.abs(finding.acrossTrackKm - 213) < 5);
    assert.ok(finding.steppedOver && finding.narrowerThanCell);
  }
  // A 1 s step and a 1° grid leave nothing to fix.
  assert.equal(findSmallSensors(imaging, 1, 1 * deg).length, 0);
  // Stepped over only, or narrower than a cell only.
  assert.ok(findSmallSensors(imaging, 60, 1 * deg).every(item => item.steppedOver && !item.narrowerThanCell));
  assert.ok(findSmallSensors(imaging, 1, 3 * deg).every(item => !item.steppedOver && item.narrowerThanCell));

  assert.equal(findSmallSensors(createDefaultMission(946728000), 60, 3 * deg).length, 0);
  const lunar = parseMission(await readFile(new URL("../../examples/lunar-eclipse-relay.json", import.meta.url), "utf8"));
  assert.equal(findSmallSensors(lunar, 60, 3 * deg).length, 0, "the lunar relays and landers are not Earth imagers, and Lantern is wide");
  assert.equal(findSmallSensors(imaging, 0, 3 * deg).length, 0);
});
