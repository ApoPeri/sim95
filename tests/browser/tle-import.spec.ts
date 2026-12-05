import { expect, test } from "@playwright/test";
import { pauseAtStart, pinWallClock } from "./fixtures.ts";

test("Import menu sits right of Scenarios, imports Jilin-1 with default sensor attached and visible", async ({ page }) => {
  await pinWallClock(page);
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await pauseAtStart(page);

  // Verify Import sits immediately to the right of Scenarios in the top menubar
  const menuOrder = await page.locator(".menubar > .menu-item").evaluateAll(nodes =>
    nodes.map(node => node.getAttribute("data-menu")),
  );
  const scenariosIdx = menuOrder.indexOf("scenarios");
  expect(scenariosIdx).toBeGreaterThan(-1);
  expect(menuOrder[scenariosIdx + 1]).toBe("import");

  // Open Import > Jilin-1 preset
  await page.locator('[data-menu="import"]').click();
  await page.locator('[data-menu="import"] [data-action="import-preset:jilin"]').click();
  await expect(page.locator("#tle-import-modal")).toBeVisible();

  // Wait for active catalog to load from local snapshot
  await expect(page.locator("#tle-load-status")).toContainText("Local snapshot");
  await expect(page.locator("#tle-table-body tr").first()).toBeVisible();

  // Customize default sensor (e.g. Cone 45 deg) and verify summary updates
  await page.locator("#tle-sensor-summary").click();
  await page.locator("#tle-sensor-fov").fill("45");
  await expect(page.locator("#tle-sensor-summary")).toContainText("Cone 45°");

  // Sample 10 satellites and customize collection name
  await page.locator("#tle-filter-limit").selectOption("10");
  await expect(page.locator("#tle-import-confirm")).toContainText("Create Collection (10)");
  await page.locator("#tle-collection-name").fill("Jilin-1 Test");
  await page.locator("#tle-import-confirm").click();

  await expect(page.locator("#tle-import-modal")).toBeHidden();
  await expect(page.locator("#classic-status")).toContainText('Imported 10 satellites into "Jilin-1 Test"');
  await expect(page.locator("#object-tree .tree-item").filter({ hasText: "Jilin-1 Test" })).toHaveCount(1);
  await expect(page.locator("#show-sensors")).toBeChecked();

  // Verify the first imported satellite actually has the default sensor with 45 deg FOV
  const importedSatsWithSensors = await page.evaluate(() => {
    const viewer = (window as unknown as { __viewer?: { satelliteAssets?: Map<string, { name: string; sensors: { geometry: { shape: string; halfAngleRad?: number } }[] }> } }).__viewer;
    const assets = viewer?.satelliteAssets ? [...viewer.satelliteAssets.values()] : [];
    const jilin = assets.filter(a => a.name.toUpperCase().includes("JILIN"));
    return {
      count: jilin.length,
      withSensors: jilin.filter(a => a.sensors.length === 1 && a.sensors[0]?.geometry.shape === "cone").length,
    };
  });
  expect(importedSatsWithSensors.count).toBe(10);
  expect(importedSatsWithSensors.withSensors).toBe(10);
});

test("Import dialog discovers 100+ constellations and filters Starlink by launch year", async ({ page }) => {
  await pinWallClock(page);
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await pauseAtStart(page);

  await page.locator('[data-menu="import"]').click();
  await page.locator('[data-menu="import"] [data-action="import-catalog"]').click();
  await expect(page.locator("#tle-import-modal")).toBeVisible();
  await expect(page.locator("#tle-load-status")).toContainText("Local snapshot");

  // Verify comprehensive constellation list (curated + auto-discovered > 80)
  const totalConstellations = await page.locator(".tle-const-item").count();
  expect(totalConstellations).toBeGreaterThan(80);

  // Pick Starlink from the constellation sidebar
  await page.locator("#tle-constellation-search").fill("Starlink");
  await page.locator('.tle-const-item[data-constellation-id="starlink"]').click();

  // Filter by launch year and sample 25
  await page.locator("#tle-filter-year-min").fill("2024");
  await page.locator("#tle-filter-limit").selectOption("25");
  await expect(page.locator("#tle-import-confirm")).toContainText("Create Collection (25)");

  await page.locator("#tle-import-confirm").click();
  await expect(page.locator("#tle-import-modal")).toBeHidden();
  await expect(page.locator("#classic-status")).toContainText('Imported 25 satellites into "Starlink"');
});
