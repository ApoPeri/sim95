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

test("a variable of one's own drives settings by formula; constraints and objectives judge the runs, and the setup is saved", async ({ page }) => {
  await page.goto("/");
  await page.locator('[data-menu="scenarios"]').click();
  await page.locator('[data-action="scenario:staggered-rings.json"]').first().click();
  await expect(page).toHaveTitle(/Staggered/i);
  const open = async () => { await page.locator('[data-menu="analysis"]').click(); await page.locator('[data-action="open-sweep"]').click(); };
  await open();
  const status = page.locator("#sweep-status"), rows = page.locator("#sweep-rows tr");
  // Two variables of one's own: planes, and satellites in each.
  for (const [index, name, from, to] of [[0, "planes", "2", "5"], [1, "each", "3", "6"]] as const) {
    await rows.nth(index).getByLabel("Object").selectOption({ label: "My variable" });
    await rows.nth(index).getByLabel("Name").fill(name);
    await rows.nth(index).getByLabel("Name").press("Tab");
    await rows.nth(index).getByLabel("From").fill(from);
    await rows.nth(index).getByLabel("To").fill(to);
    await rows.nth(index).getByLabel("Steps").fill("4");
  }
  await page.locator("#sweep-add-value").click();
  const value = page.locator("#sweep-values .sweep-item").first();
  await value.getByLabel("Name", { exact: true }).fill("total");
  await value.getByLabel("Formula").fill("planes * ");
  await value.getByLabel("Insert a name").selectOption("each");
  await expect(value.getByLabel("Formula")).toHaveValue("planes * each");
  for (const [index, label, formula] of [[0, "Satellites", "total"], [1, "Planes", "planes"]] as const) {
    await page.locator("#sweep-add-setting").click();
    const setting = page.locator("#sweep-settings .sweep-item").nth(index);
    await setting.getByLabel("Object").selectOption("rings");
    await setting.getByLabel("Variable").selectOption({ label });
    await setting.getByLabel("Formula").fill(formula);
  }
  for (const box of await page.locator("#sweep-analyses input").all()) await box.uncheck();
  await page.locator("#sweep-analyses label", { hasText: /^\s*Coverage$/ }).locator("input").check();
  await page.locator("#sweep-duration").fill("2");
  await expect(status).toHaveText("16 runs");

  // A constraint on what is known beforehand leaves runs out.
  await page.locator("#sweep-add-constraint").click();
  const constraint = page.locator("#sweep-constraints .sweep-item");
  await constraint.nth(0).getByLabel("Quantity").selectOption("total");
  await constraint.nth(0).getByLabel("Condition").selectOption("max");
  await constraint.nth(0).getByLabel("Limit").fill("20");
  await expect(status).toHaveText("13 runs (constraints rule out 3 more)");
  // Renaming follows into the formulas.
  await rows.nth(1).getByLabel("Name").fill("per_plane");
  await rows.nth(1).getByLabel("Name").press("Tab");
  await expect(value.getByLabel("Formula")).toHaveValue("planes * per_plane");
  await page.locator("#sweep-add-objective").click();
  await page.locator("#sweep-objectives").getByLabel("Quantity").selectOption("coverage_time_covered");
  await page.locator("#sweep-add-objective").click();
  await page.locator("#sweep-objectives .sweep-item").nth(1).getByLabel("Goal").selectOption("min");
  await page.locator("#sweep-objectives .sweep-item").nth(1).getByLabel("Quantity").selectOption("total");
  await page.locator("#sweep-run").click();
  await expect(status).toHaveText("13 runs; 13 meet the constraints", { timeout: 30_000 });
  await expect(page.locator("#sweep-table th", { hasText: "Score" })).toHaveAttribute("aria-sort", "descending");
  await page.screenshot({ path: test.info().outputPath("setup.png") });
  const table = page.locator("#sweep-table tbody tr");
  await expect(table.first()).toContainText("★");

  // A limit on a result, set after the runs, judges them at once.
  await page.locator("#sweep-add-constraint").click();
  await constraint.nth(1).getByLabel("Quantity").selectOption("coverage_time_covered");
  await constraint.nth(1).getByLabel("Limit").fill("1000");
  await expect(status).toHaveText("0 of 13 runs; none meet the constraints");
  await expect(constraint.nth(1)).toContainText("0 of 13 meet it");
  await constraint.nth(1).getByLabel("Remove constraint").click();
  await page.locator("#sweep-show").selectOption("pareto");
  const front = await table.count();
  expect(front).toBeGreaterThan(0);
  await expect(page.locator("#sweep-table tbody td:first-child", { hasText: "★" })).toHaveCount(front);

  // The setup is in the scenario, and loading a run applies the formulas.
  await page.locator("#sweep-save").click();
  await expect(status).toHaveText("Setup saved in the scenario");
  await page.locator("#sweep-show").selectOption("all");
  // The example's own analyses name satellites up to the 20th, so a smaller constellation is refused.
  await table.filter({ has: page.locator("td:nth-child(5)", { hasText: /^20$/ }) }).first().click();
  await page.locator("#sweep-body").evaluate(node => { node.scrollTop = node.scrollHeight; });
  await page.screenshot({ path: test.info().outputPath("results.png") });
  await page.locator("#sweep-load").click();
  await expect(page.locator("#sweep-modal")).toBeHidden();
  await open();
  await expect(rows.nth(1).getByLabel("Name")).toHaveValue("per_plane");
  await expect(page.locator("#sweep-plot .plot-lines path")).toHaveCount(13);
});

test("a sweep can be a random sample, of any setting by its path, by equal ratios or a list of values", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await page.locator('[data-menu="analysis"]').click();
  await page.locator('[data-action="open-sweep"]').click();
  const row = (index: number) => page.locator("#sweep-rows tr").nth(index), status = page.locator("#sweep-status");
  await row(1).getByLabel("Spacing").selectOption("list");
  await row(1).getByLabel("Values").fill("30, 60, 90");
  await expect(status).toHaveText("15 runs");
  await row(0).getByLabel("Object").selectOption({ label: "Any setting" });
  await expect(status).toContainText("Enter the path");
  await row(0).getByLabel("Path").fill("stations[nowhere].position.heightM");
  await expect(page.locator("#sweep-run")).toBeDisabled();
  await row(0).getByLabel("Object").selectOption({ label: "My variable" });
  await row(0).getByLabel("From").fill("1");
  await row(0).getByLabel("To").fill("1000");
  await row(0).getByLabel("Spacing").selectOption("log");
  await page.locator("#sweep-sampling").selectOption("random");
  await expect(row(0).getByLabel("Steps")).toBeDisabled();
  await page.locator("#sweep-count").fill("40");
  await expect(status).toHaveText("40 runs");
});

test("a setup saved in a file fills the form when the file opens, and what the scenario lacks is left out", async ({ page }) => {
  await page.route("**/scenarios/staggered-rings.json*", async route => {
    const response = await route.fetch(), scenario = await response.json();
    await route.fulfill({ response, json: { ...scenario, sweep: {
      variables: [{ name: "planes", values: [2, 4] }, { name: "alt", object: "rings", setting: "altitude", from: 500, to: 900, steps: 3 }, { name: "gone", object: "deleted", setting: "altitude", from: 1, to: 2 }],
      values: [{ name: "swath", unit: "km", formula: "2 * alt * tand(20)" }], settings: [{ object: "rings", setting: "planes", formula: "planes" }],
      constraints: [{ of: "swath", min: 400, max: 600 }, { of: "planes < alt" }], objectives: [{ of: "coverage_area_seen", goal: "target", target: 80, weight: 2 }],
      analyses: ["sweep-coverage"], durationS: 7200,
    } } });
  });
  await page.goto("/");
  await page.locator('[data-menu="scenarios"]').click();
  await page.locator('[data-action="scenario:staggered-rings.json"]').first().click();
  await expect(page).toHaveTitle(/Staggered/i);
  await page.locator('[data-menu="analysis"]').click();
  await page.locator('[data-action="open-sweep"]').click();
  await expect(page.locator("#sweep-rows tr")).toHaveCount(2);
  await expect(page.locator("#sweep-rows").getByLabel("Values")).toHaveValue("2, 4");
  await expect(page.locator("#sweep-values").getByLabel("Formula")).toHaveValue("2 * alt * tand(20)");
  const constraints = page.locator("#sweep-constraints .sweep-item");
  await expect(constraints.nth(0).getByLabel("Condition")).toHaveValue("between");
  await expect(constraints.nth(1).getByLabel("Formula")).toHaveValue("planes < alt");
  await expect(page.locator("#sweep-objectives").getByLabel("Quantity")).toHaveValue("coverage_area_seen");
  await expect(page.locator("#sweep-objectives").getByLabel("Target")).toHaveValue("80");
  await expect(page.locator("#sweep-duration")).toHaveValue("2");
  await expect(page.locator("#sweep-status")).toHaveText("2 runs (constraints rule out 4 more)");
  await page.locator("#sweep-run").click();
  await expect(page.locator("#sweep-status")).toHaveText("2 runs; 2 meet the constraints", { timeout: 30_000 });
  await page.screenshot({ path: process.env.SWEEP_SHOT ?? test.info().outputPath("saved.png") });
});
