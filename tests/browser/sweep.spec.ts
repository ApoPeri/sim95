import { expect, test } from "@playwright/test";

test("a sweep runs every combination, filters and sorts them, and loads a run into the scene", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await page.locator('.level-switch button', { hasText: "Advanced" }).click();
  await page.locator('[data-menu="analysis"]').click();
  await page.locator('[data-action="open-sweep"]').click();
  await expect(page.locator("#sweep-status")).toHaveText("25 runs");
  const box = (row: number, label: string) => page.locator("#sweep-rows tr").nth(row).getByLabel(label, { exact: true });
  await expect(box(0, "Variable").locator("option:checked")).toHaveText("SMA (km)");
  await expect(box(1, "Variable").locator("option:checked")).toHaveText("Inc (deg)");
  await box(0, "From").fill("7000");
  await box(0, "To").fill("9000");
  await box(0, "Steps").fill("3");
  await box(1, "From").fill("20");
  await box(1, "To").fill("80");
  await box(1, "Steps").fill("4");
  await expect(page.locator("#sweep-status")).toHaveText("12 runs");
  await box(1, "Steps").fill("");
  await expect(page.locator("#sweep-run")).toBeDisabled();
  await box(1, "Steps").fill("4");
  await page.locator("#sweep-duration").fill("6");
  await page.locator("#sweep-run").click();
  await expect(page.locator("#sweep-run")).toHaveText("Run", { timeout: 30_000 });
  await expect(page.locator("#sweep-status")).toHaveText("12 runs");
  await expect(page.locator("#sweep-plot .plot-lines path")).toHaveCount(12);
  const rows = page.locator("#sweep-table tbody tr");
  await expect(rows).toHaveCount(12);

  // Drag along the first axis: only its top value stays.
  const svg = (await page.locator("#sweep-plot svg").boundingBox())!;
  await page.mouse.move(svg.x + 46, svg.y + 5);
  await page.mouse.down();
  await page.mouse.move(svg.x + 46, svg.y + 60, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator("#sweep-status")).toHaveText("4 of 12 runs");
  await expect(rows).toHaveCount(4);
  // Sort by inclination, highest first, and load that run.
  const inclination = page.locator("#sweep-table th", { hasText: "Inc" });
  await inclination.locator("button").click();
  await inclination.locator("button").click();
  await expect(inclination).toHaveAttribute("aria-sort", "descending");
  await rows.first().click();
  await expect(page.locator("#sweep-plot .plot-overlay path")).toHaveCount(2);
  await page.locator("#sweep-load").click();
  await expect(page.locator("#sweep-modal")).toBeHidden();
  await expect(page.locator("#prop-sma")).toHaveValue(/^9000(\.0+)?$/);
  await expect(page.locator("#prop-inc")).toHaveValue(/^80(\.0+)?$/);

  // The results are kept, and another run can be loaded after the first.
  await page.locator('[data-menu="analysis"]').click();
  await page.locator('[data-action="open-sweep"]').click();
  await expect(page.locator("#sweep-plot .plot-lines path")).toHaveCount(12);
  await rows.last().click();
  await page.locator("#sweep-load").click();
  await expect(page.locator("#prop-inc")).toHaveValue(/^20(\.0+)?$/);
  const download = page.waitForEvent("download");
  await page.locator('[data-menu="analysis"]').click();
  await page.locator('[data-action="open-sweep"]').click();
  await page.locator("#sweep-csv").click();
  expect((await download).suggestedFilename()).toBe("sweep.csv");
});

test("combinations that are not a valid constellation are counted, and a click on a title colours by it", async ({ page }) => {
  await page.goto("/");
  await page.locator('[data-menu="scenarios"]').click();
  await page.locator('[data-action="scenario:staggered-rings.json"]').first().click();
  await expect(page).toHaveTitle(/Staggered/i);
  await page.locator('.level-switch button', { hasText: "Advanced" }).click();
  await page.locator('[data-menu="analysis"]').click();
  await page.locator('[data-action="open-sweep"]').click();
  const row = (index: number) => page.locator("#sweep-rows tr").nth(index);
  for (const [index, label] of [[0, "Satellites"], [1, "Planes"]] as const) {
    await row(index).getByLabel("Object").selectOption("rings");
    await row(index).getByLabel("Variable", { exact: true }).selectOption({ label });
  }
  await row(0).getByLabel("From").fill("10");
  await row(0).getByLabel("To").fill("20");
  await row(0).getByLabel("Steps").fill("2");
  for (const box of await page.locator("#sweep-analyses input").all()) await box.uncheck();
  await page.locator("#sweep-analyses label", { hasText: /^\s*Coverage$/ }).locator("input").check();
  await page.locator("#sweep-duration").fill("3");
  await page.locator("#sweep-run").click();
  await expect(page.locator("#sweep-status")).toHaveText(/7 runs; 1 failed \(.*planes/, { timeout: 15_000 });
  const title = page.locator(".plot-titles button", { hasText: "Planes" });
  await title.click();
  await expect(title).toHaveAttribute("aria-pressed", "true");
});
