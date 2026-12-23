import { expect, test } from "@playwright/test";

// A first visit: nothing remembered.
test.use({ storageState: { cookies: [], origins: [] } });

test("a first visit gets the Simple view; Advanced shows the rest and is remembered", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  const simple = page.locator("#btn-level-simple"), advanced = page.locator("#btn-level-advanced");
  await expect(simple).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".panel-tab:visible")).toHaveText(["Properties"]);
  await expect(page.locator('[data-menu="camera"]')).toBeHidden();
  await page.locator(".tree-item", { hasText: "Sat-1" }).first().click();
  await expect(page.locator("#prop-sma")).toBeVisible();
  for (const id of ["prop-raan", "prop-argp", "prop-ma"]) await expect(page.locator(`#${id}`)).toBeVisible();
  for (const id of ["prop-epoch", "prop-propagator", "mnv-fieldset", "bus-config-fieldset"]) await expect(page.locator(`#${id}`)).toBeHidden();

  // Hidden settings survive an edit.
  const raan = await page.locator("#prop-raan").inputValue();
  await page.locator("#prop-sma").fill("6928.137");
  await page.locator("#prop-ecc").fill("0");
  await page.keyboard.press("Tab");
  expect(await page.locator("#prop-raan").inputValue()).toBe(raan);

  await advanced.click();
  await expect(page.locator(".panel-tab:visible")).toHaveCount(5);
  await expect(page.locator("#prop-propagator")).toBeVisible();
  await page.reload();
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await expect(advanced).toHaveAttribute("aria-pressed", "true");
  await simple.click();
  await expect(page.locator('[data-menu="camera"]')).toBeHidden();
});

test("the Simple view opens on a target, and picking another takes its picture, waiting for the satellite's pass if need be", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await page.locator('#getting-started [data-action="scenario:synthetic-imagery.json"]').click();
  await expect(page.locator(".tree-item", { hasText: "Optical-1" })).toBeVisible();
  await page.locator("#img-scene").evaluate((node: HTMLSelectElement) => { node.value = "canal"; });
  await page.locator('[data-menu="analysis"]').click();
  await page.locator('[data-action="open-imaging"]').click();
  await expect(page.locator("#img-opt-ifov")).toBeHidden();
  const status = page.locator("#img-status");
  await expect(page.locator("#img-target")).not.toHaveValue(/boresight/);
  await expect(status).toContainText(/max elevation\.[^]*pixel [\d.]+ m/, { timeout: 20_000 });
  await page.locator("#img-target").selectOption("imaging:any-place");
  await page.locator("#img-place").fill("-33.8568, 151.2153");
  await page.locator("#img-place").blur();
  await expect(status).toContainText(/pixel [\d.]+ m/, { timeout: 20_000 });
  await expect(status).toContainText("Clock moved to the next pass");
  await expect(status).not.toContainText("Irradiance");
  await page.locator("#btn-img-more").click();
  await expect(page.locator("#img-opt-ifov")).toBeVisible();
  await expect(status).toContainText("Irradiance");
});
