import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { pauseAtStart, pinWallClock } from "./fixtures.ts";

const scenario = readFileSync(new URL("../../examples/leo-imaging-passes.json", import.meta.url));

interface PassOverlayProbe {
  readonly tracks: number;
  readonly active: number;
  readonly ring: number;
  readonly kinds: readonly string[];
}

async function overlay(page: Page): Promise<PassOverlayProbe> {
  return page.evaluate(() => {
    interface Line { readonly geometry: { readonly drawRange: { readonly count: number } }; readonly visible: boolean }
    const viewer = (window as unknown as { __viewer: { passTrails: Record<string, { dim: Line; active: Line }>; passFootprint: Line; passOverlay: { kinds: string[] } | null } }).__viewer;
    let tracks = 0;
    let active = 0;
    for (const lines of Object.values(viewer.passTrails)) {
      if (!lines.dim.visible) continue;
      tracks += lines.dim.geometry.drawRange.count;
      active += lines.active.geometry.drawRange.count;
    }
    return { tracks, active, ring: viewer.passFootprint.geometry.drawRange.count, kinds: viewer.passOverlay?.kinds ?? [] };
  });
}

test.beforeEach(async ({ page }) => {
  await pinWallClock(page);
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await pauseAtStart(page);
  await page.locator("#scenario-file").setInputFiles({ name: "leo-imaging-passes.json", mimeType: "application/json", buffer: scenario });
  await expect(page).toHaveTitle(/LEO imaging passes/);
  await expect(page.locator("#sim-time")).toHaveAttribute("datetime", "2026-03-01T00:00:00.000Z");
  await page.locator('[data-tab="coord"]').click();
});

test("target passes draw each satellite's ground track cropped to the target's visibility ring", async ({ page }) => {
  await expect(page.locator("#pass-target")).toHaveValue("evanston");
  await page.locator("#pass-days").fill("1");
  await page.locator("#pass-draw").selectOption("86400");
  await page.locator("#btn-pass-show").click();
  await expect(page.locator("#pass-status")).toContainText("passes over Evanston from 20 satellites");
  await expect(page.locator("#pass-status")).toContainText("ground track cropped to each pass");
  // A pass run simulates the whole window, so it leaves the clock at the end of it.
  await expect(page.locator("#sim-time")).toHaveAttribute("datetime", "2026-03-02T00:00:00.000Z");
  await expect.poll(async () => (await overlay(page)).tracks).toBeGreaterThan(100);
  expect((await overlay(page)).ring).toBe(360);
  await page.locator("#btn-pass-clear").click();
  await expect(page.locator("#pass-status")).toHaveText("Passes cleared.");
  await expect.poll(async () => await overlay(page)).toEqual({ tracks: 0, active: 0, ring: 0, kinds: [] });
});

test("a pass in progress is highlighted and annotated with its satellite, window and peak elevation", async ({ page }) => {
  await page.locator("#pass-days").fill("1");
  await page.locator("#btn-pass-show").click();
  await expect(page.locator("#pass-status")).toContainText("passes over Evanston");
  await expect(page.locator(".pass-annotation")).toHaveCount(0);
  // Freeze the clock inside the highest pass of the day with a cinematic.
  await page.locator('[data-menu="camera"]').click();
  await page.locator('[data-menu="camera"] [data-action="camera-editor"]').click();
  await page.locator("#btn-cinematic-paste").click();
  await page.locator("#cinematic-source").fill(JSON.stringify({
    format: "sim95-cinematic", version: 1, title: "Pass hold",
    timeline: { durationS: 60, loop: true, keyframes: [{ at: 0, rate: 0, simTime: "2026-03-01T18:49:00Z", camera: { type: "orbit", target: "evanston", rangeKm: 7000, elevationDeg: 85 } }] },
  }));
  await page.locator("#btn-cinematic-run").click();
  await expect(page.locator("#sim-time")).toHaveAttribute("datetime", "2026-03-01T18:49:00.000Z");
  const annotation = page.locator(".pass-annotation");
  await expect(annotation).toHaveCount(1);
  await expect(annotation).toBeVisible();
  await expect(annotation).toHaveText(/Imaging-20 \d\.\d\n\d{2}:\d{2}–\d{2}:\d{2} · \d+° max/);
  await expect.poll(async () => (await overlay(page)).active).toBeGreaterThan(0);
});

test("passes record whichever orbit trails are active, and the contact panel can run them", async ({ page }) => {
  await page.locator("#pass-days").fill("1");
  await page.locator("#btn-pass-show").click();
  await expect(page.locator("#pass-status")).toContainText("ground track cropped");
  await expect.poll(async () => (await overlay(page)).tracks).toBeGreaterThan(0);
  const groundOnly = (await overlay(page)).tracks;
  expect((await overlay(page)).kinds).toEqual(["groundTrack"]);

  // With no trail checked the panel falls back to the ground track; checking trails takes over.
  await page.locator("#coord-show-eci-trail").check();
  await expect(page.locator("#pass-status")).toContainText("inertial trail cropped to each pass");
  await expect.poll(async () => (await overlay(page)).tracks).toBe(groundOnly);
  expect((await overlay(page)).kinds).toEqual(["eci"]);

  await page.locator("#coord-show-ground-track").check();
  await expect(page.locator("#pass-status")).toContainText("ground track + inertial trail cropped to each pass");
  await expect.poll(async () => (await overlay(page)).tracks).toBe(groundOnly * 2);
  expect((await overlay(page)).kinds).toEqual(["groundTrack", "eci"]);

  // Re-running for a settings change keeps the same window, so the clock stays put.
  await expect(page.locator("#sim-time")).toHaveAttribute("datetime", "2026-03-02T00:00:00.000Z");

  await page.locator("#btn-pass-csv").click();
  await expect(page.locator("#results-modal-output")).toContainText("start_utc,end_utc,duration_s,satellite_id");
  await expect(page.locator("#results-modal-output")).toContainText("imaging-20-sat-");
  await page.locator("#results-modal-close-btn").click();

  // Running it from the Contact Analysis panel reuses that window and target.
  await page.locator('[data-tab="analysis"]').click();
  await page.locator("#analysis-duration").fill("12");
  await page.locator("#analysis-step").fill("30");
  await page.locator("#analysis-target-picker .analysis-picker-group").filter({ hasText: "Ground Targets" }).locator(".analysis-picker-item input").first().check();
  await page.locator("#btn-pass-trails").click();
  await expect(page.locator("#tab-coord")).toBeVisible();
  await expect(page.locator("#pass-days")).toHaveValue("0.5");
  await expect(page.locator("#pass-step")).toHaveValue("30");
  await expect(page.locator("#pass-status")).toContainText("passes over Evanston");
  await expect(page.locator("#sim-time")).toHaveAttribute("datetime", "2026-03-02T12:00:00.000Z");
});

test("pass trails stay fixed over the target as the clock advances", async ({ page }) => {
  await page.locator("#coord-show-eci-trail").check();
  await page.locator("#coord-show-ground-track").uncheck();
  await page.locator("#pass-days").fill("0.25");
  await page.locator("#btn-pass-show").click();
  await expect(page.locator("#pass-status")).toContainText("inertial trail cropped to each pass");
  await expect.poll(async () => (await overlay(page)).tracks).toBeGreaterThan(0);
  await page.locator('[data-menu="camera"]').click();
  await page.locator('[data-menu="camera"] [data-action="camera-editor"]').click();
  await page.locator("#btn-cinematic-paste").click();

  // The overlay belongs to one ground target, so the drawn arc must keep its distance to
  // that target's marker in the rendered scene however far the clock moves. An inertial
  // trail left in the inertial frame drifts east as the Earth turns, which is the bug.
  const separationAt = async (iso: string): Promise<number> => {
    await page.locator("#cinematic-source").fill(JSON.stringify({
      format: "sim95-cinematic", version: 1, title: `Hold ${iso}`,
      timeline: { durationS: 300, loop: true, keyframes: [{ at: 0, rate: 0, simTime: iso, camera: { type: "earth", altitudeKm: 30000 } }] },
    }));
    await page.locator("#btn-cinematic-run").click();
    await expect(page.locator("#sim-time")).toHaveAttribute("datetime", iso.replace("Z", ".000Z"));
    return page.evaluate(() => {
      interface Point { applyMatrix4(matrix: unknown): Point; distanceTo(other: Point): number }
      interface Attribute { getX(index: number): number; getY(index: number): number; getZ(index: number): number }
      const viewer = (window as unknown as { __viewer: {
        camera: { position: { constructor: new (x: number, y: number, z: number) => Point } };
        scene: { updateMatrixWorld(force: boolean): void };
        earth: { matrixWorld: unknown };
        passOverlay: { passes: readonly { apex: { eci?: readonly number[] } }[] } | null;
        stationMarkers: { geometry: { getAttribute(name: string): Attribute }; matrixWorld: unknown };
      } }).__viewer;
      viewer.scene.updateMatrixWorld(true);
      const Vector = viewer.camera.position.constructor;
      const anchor = viewer.passOverlay!.passes[0]!.apex.eci!;
      const trail = new Vector(anchor[0]! / 6378137, anchor[2]! / 6378137, -anchor[1]! / 6378137).applyMatrix4(viewer.earth.matrixWorld);
      const attribute = viewer.stationMarkers.geometry.getAttribute("position");
      const marker = new Vector(attribute.getX(0), attribute.getY(0), attribute.getZ(0)).applyMatrix4(viewer.stationMarkers.matrixWorld);
      return Number(trail.distanceTo(marker).toFixed(6));
    });
  };
  const early = await separationAt("2026-03-01T06:00:00Z");
  const later = await separationAt("2026-03-01T18:00:00Z");
  expect(early).toBeGreaterThan(0);
  expect(later).toBeCloseTo(early, 5);
});
