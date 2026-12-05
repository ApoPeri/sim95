import { expect, test, type Page } from "@playwright/test";
import { openLayers, pinWallClock } from "./fixtures.ts";

async function action(page: Page, menu: string, name: string): Promise<void> {
  await page.locator(`[data-menu="${menu}"]`).click();
  await page.locator(`[data-menu="${menu}"] [data-action="${name}"]`).click();
}

test.beforeEach(async ({ page }) => {
  await pinWallClock(page);
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
});

test("File > Export writes a TLE file for every satellite", async ({ page }) => {
  const downloadEvent = page.waitForEvent("download");
  await action(page, "file", "export");
  const file = await downloadEvent;
  expect(file.suggestedFilename()).toBe("satellites.tle");
  const text = await (await file.createReadStream()).toArray().then(chunks => Buffer.concat(chunks).toString("utf8"));
  const lines = text.trimEnd().split("\n");
  expect(lines.length).toBe(8 * 3);
  expect(lines[0]).toBe("Sat-1");
  expect(lines[1]).toMatch(/^1 10000U /);
  expect(lines[2]).toMatch(/^2 10000 /);
  for (const line of lines.filter(item => /^[12] /.test(item))) expect(line).toHaveLength(69);
  await expect(page.locator("#classic-status")).toHaveText("Exported 8 satellites to TLE");
});

test("Analysis > Access and Lighting write the legacy reports to the results panel", async ({ page }) => {
  await action(page, "analysis", "run-access");
  await expect(page.locator("#tab-analysis")).toBeVisible();
  await expect(page.locator("#analysis-output")).toContainText("Access Report\n========================================");
  await expect(page.locator("#analysis-output")).toContainText(/Atlanta: \d+\/8 satellites in view/);
  await expect(page.locator("#results-modal")).toBeHidden();
  await action(page, "analysis", "run-lighting");
  await expect(page.locator("#analysis-output")).toContainText("Lighting Times Report");
  await expect(page.locator("#analysis-output")).toContainText("Current sun position:");
  await expect(page.locator("#analysis-output")).toContainText(/Tokyo: (Daylight|Night) \(\d+\.\d° from subsolar\)/);
  await page.locator('[data-tab="properties"]').click();
  await action(page, "analysis", "show-results");
  await expect(page.locator("#tab-analysis")).toBeVisible();
  await expect(page.locator("#results-modal")).toBeHidden();
});

test("Help menu shows the legacy help and shortcut dialogs; Edit > Delete needs no confirmation", async ({ page }) => {
  const messages: string[] = [];
  page.on("dialog", dialog => { messages.push(dialog.message()); void dialog.accept(); });
  await action(page, "help", "help-contents");
  await action(page, "help", "help-shortcuts");
  await expect.poll(() => messages.length).toBe(2);
  expect(messages[0]).toContain("oldreliable Help");
  expect(messages[1]).toContain("Keyboard Shortcuts:");
  await page.locator("#object-tree .tree-item").filter({ hasText: "Sat-8" }).first().click();
  await action(page, "edit", "delete");
  await expect(page.locator("#classic-status")).toHaveText("Deleted");
  expect(messages).toHaveLength(2);
  await expect(page.locator("#object-tree .tree-item").filter({ hasText: "Sat-8" })).toHaveCount(0);
});

test("the toolbar Layers Clouds checkbox shows and hides the cloud layer", async ({ page }) => {
  const cloudsVisible = async (): Promise<boolean | null> => page.evaluate(() => {
    const viewer = (window as unknown as { __viewer: { cloudsMesh: { visible: boolean } | null } }).__viewer;
    return viewer.cloudsMesh === null ? null : viewer.cloudsMesh.visible;
  });
  // The cloudless day map is the basemap, so the separate cloud layer starts off. Its 11 MB map
  // loads the first time the layer is shown, so until then there is no mesh at all (null).
  await expect(page.locator("#show-clouds")).not.toBeChecked();
  expect(await cloudsVisible()).not.toBe(true);
  await openLayers(page);
  await page.locator("#show-clouds").check();
  await expect.poll(cloudsVisible).toBe(true);
  await page.locator("#show-clouds").uncheck();
  await expect.poll(cloudsVisible).toBe(false);
});
