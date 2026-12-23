import { expect, test } from "@playwright/test";
import { pauseAtStart, pinWallClock } from "./fixtures.ts";

test("the Report tab shows a scenario's study, runs its analyses across cases and switches case", async ({ page }) => {
  await pinWallClock(page);
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await pauseAtStart(page);
  page.on("dialog", dialog => dialog.accept());
  // Without a study the tab says how to add one.
  await page.locator('.panel-tab[data-tab="report"]').click();
  await expect(page.locator("#report-empty")).toBeVisible();

  await page.locator('[data-menu="scenarios"]').click();
  await page.locator('[data-menu="scenarios"] [data-action="scenario:leo-imaging-passes.json"]').click();
  await expect(page).toHaveTitle(/LEO imaging passes/);
  // The saved view sets the clock rate.
  await expect(page.locator("#time-rate")).toHaveValue("30");
  await page.locator('.panel-tab[data-tab="report"]').click();
  await expect(page.locator("#report-empty")).toBeHidden();
  await expect(page.locator("#report-study")).toContainText("20-satellite Walker constellation");
  await expect(page.locator("#report-study")).toContainText("Assumptions");
  await expect(page.locator("#report-assets")).toContainText("Imaging target");
  await expect(page.locator("#report-case option")).toHaveText(["Base scenario (no case)", "Baseline, 500 km", "600 km orbit", "Wider imager (±18°)"]);

  await page.locator("#report-run").click();
  await expect(page.locator("#report-status")).toContainText("6 results", { timeout: 60_000 });
  const imaging = page.locator(".report-analysis").filter({ hasText: "Imaging windows per target" });
  await expect(imaging.locator("table").first()).toContainText("Longest gap, Evanston");
  await expect(imaging.locator("table").first().locator("th")).toHaveText(["", "Baseline, 500 km", "600 km orbit", "Wider imager (±18°)"]);
  await expect(page.locator("#report-csv")).toBeEnabled();

  // Switching case changes the scenario and keeps the results.
  await page.locator("#report-case").selectOption("high");
  await expect(page.locator("#report-case-description")).toContainText("raised by 100 km");
  await expect(imaging.locator("table").first()).toBeVisible();
  await page.locator('.panel-tab[data-tab="properties"]').click();
  await page.locator('#object-tree .tree-item[data-id="imaging-20-sat-1"]').click();
  await expect(page.locator("#prop-sma")).toHaveValue("6978.137");

  // Clicking a timeline event moves the clock.
  await page.locator('.panel-tab[data-tab="report"]').click();
  await page.locator("#report-events button", { hasText: "Half day" }).click();
  await expect(page.locator("#sim-time")).toContainText("2026-03-01 12:00:00");
});
