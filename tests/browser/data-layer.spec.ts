import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { pauseAtStart, pinWallClock } from "./fixtures.ts";

test("an ephemeris satellite opens, flies and shows that its elements are a stand-in", async ({ page }) => {
  await pinWallClock(page);
  await page.goto("/?scenario=scenarios/sounding-rocket-tracking.json&t=840");
  await expect(page).toHaveTitle("Old Reliable - [Sounding rocket tracking]", { timeout: 20_000 });
  await pauseAtStart(page);
  await page.locator(".tree-item", { hasText: "Sounding rocket" }).click();
  await expect(page.locator("#prop-ephemeris-note")).toContainText("93 rows, ECEF frame");
  await expect(page.locator("#prop-sma")).toBeDisabled();
  await expect(page.locator("#prop-propagator")).toBeDisabled();
});

test("opening a file names the fields the simulator will ignore", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  page.on("dialog", dialog => dialog.accept());
  const scenario = JSON.parse(readFileSync(new URL("../../examples/leo-imaging-passes.json", import.meta.url), "utf8"));
  scenario.satellites[0].propogator = "j2";
  scenario["x-mine"] = { kept: true };
  await page.locator("#scenario-file").setInputFiles({ name: "typo.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(scenario)) });
  await expect(page.locator(".statusbar-item").first()).toContainText("1 unknown field ignored: satellites[imaging-20-sat-1].propogator");
});

test("following the rocket, the camera closes to metres and the vehicle is drawn at true scale", async ({ page }) => {
  await page.goto("/?embed=1&scenario=scenarios/sounding-rocket-tracking.json&t=640&follow=rocket&play=0");
  await page.waitForFunction(() => (window as unknown as { __viewer?: unknown }).__viewer, null, { timeout: 20_000 });
  await page.waitForTimeout(1500);
  await page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const viewer = (window as any).__viewer;
    const offset = viewer.camera.position.clone().sub(viewer.controls.target).setLength(1 / 6378137);
    viewer.camera.position.copy(viewer.controls.target).add(offset);
    viewer.controls.update();
  });
  await expect.poll(() => page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const viewer = (window as any).__viewer;
    const distanceM = viewer.camera.position.distanceTo(viewer.controls.target) * 6378137;
    return { close: distanceM > 8 && distanceM < 10, nearBelowVehicle: viewer.camera.near * 6378137 < distanceM - 6, shown: [...viewer.shapesShown] };
  }), { timeout: 10_000 }).toEqual({ close: true, nearBelowVehicle: true, shown: ["rocket"] });
});
