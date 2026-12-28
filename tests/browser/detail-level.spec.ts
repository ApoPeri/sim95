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
  await page.locator('[data-menu="scenarios"]').click();
  await page.locator('[data-menu="scenarios"] [data-action="scenario:synthetic-imagery.json"]').click();
  await expect(page.locator(".tree-item", { hasText: "Optical-1" })).toBeVisible();
  await page.locator("#img-scene").evaluate((node: HTMLSelectElement) => { node.value = "canal"; });
  await page.getByRole("button", { name: "Imagery", exact: true }).click();
  await expect(page.locator("#img-opt-ifov")).toBeHidden();
  const status = page.locator("#img-status");
  await expect(page.locator("#img-target")).not.toHaveValue(/boresight/);
  await expect(status).toContainText(/max elevation\.[^]*pixel [\d.]+ m/, { timeout: 20_000 });
  await page.locator("#img-target").selectOption("imaging:any-place");
  await page.locator("#img-place").fill("-33.8568, 151.2153");
  await page.locator("#img-place").blur();
  // Not the first picture's words, which stay until the next is under way.
  await expect(status).toContainText(/Clock moved to the next pass[^]*pixel [\d.]+ m/, { timeout: 20_000 });
  await expect(status).not.toContainText("Irradiance");
  await page.locator("#btn-img-more").click();
  await page.locator("#img-setup").getByRole("button", { name: "Camera", exact: true }).click();
  await expect(page.locator("#img-opt-ifov")).toBeVisible();
  await expect(status).toContainText("Irradiance");
  await page.locator("#img-opt-north").check();
  await expect(status).toContainText("north up", { timeout: 20_000 });
  await expect(status).not.toContainText("as the camera sees it");
});

test("a place picked while another's picture is being made still gets its pass", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await page.locator('[data-menu="scenarios"]').click();
  await page.locator('[data-menu="scenarios"] [data-action="scenario:synthetic-imagery.json"]').click();
  await expect(page.locator(".tree-item", { hasText: "Optical-1" })).toBeVisible();
  await page.locator("#img-scene").evaluate((node: HTMLSelectElement) => { node.value = "canal"; });
  await page.getByRole("button", { name: "Imagery", exact: true }).click();
  const status = page.locator("#img-status");
  await expect(status).toContainText(/pixel [\d.]+ m/, { timeout: 20_000 });
  await page.locator("#img-target").selectOption("imaging:any-place");
  // Each while the one before it renders.
  for (const place of ["-33.8568, 151.2153", "40.7, -74.0", "-22.95, -43.2"]) {
    await page.locator("#img-place").fill(place);
    await page.locator("#img-place").blur();
    await expect(page.locator("#btn-img-render")).toBeDisabled();
    await page.waitForTimeout(350);
  }
  await expect(status).toContainText(/Clock moved to the next pass[^]*pixel [\d.]+ m/, { timeout: 25_000 });
});

test("Getting Started opens each mission on what it is about: passes drawn over the target, and a picture", async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await page.locator("#getting-started").getByRole("button", { name: "LEO imaging passes" }).click();
  await expect(page.locator("#getting-started")).toBeHidden();
  await expect(page.locator("#pass-status")).toBeVisible();
  await expect(page.locator("#pass-status")).toContainText(/\d+ passes over Evanston from 20 satellites/);

  const story = page.locator("#story"), step = (name: string) => story.getByRole("button", { name }).click();
  await step("Best pass");
  await expect(page.locator("#sim-time")).toContainText("2026-03-01 18:4");
  await expect(page.locator("#playback-state")).toHaveText("Playing");
  await step("Compare designs");
  // What the card says is what the study finds.
  await expect(story).toContainText("from 22 hours to 5");
  await expect(page.locator("#report-results tr", { hasText: "Longest gap, Evanston" })).toHaveText(/22\.\d+ h5\.\d+ h22\.\d+ h/, { timeout: 30_000 });
  await page.locator("#img-scene").evaluate((node: HTMLSelectElement) => { node.value = "canal"; });
  await page.locator('[data-menu="help"]').click();
  await page.locator('[data-action="getting-started"]').click();
  await page.locator("#getting-started").getByRole("button", { name: "Satellite pictures" }).click();
  await expect(page.locator("#imaging-modal")).toBeVisible();
  await expect(page.locator("#img-target")).toHaveValue("suez-canal");
  await expect(page.locator("#img-status")).toContainText(/Clock moved to the next pass[^]*pixel [\d.]+ m/, { timeout: 20_000 });
  // The card goes where it can be used, over the window.
  await step("Low Sun");
  await expect(page.locator("#img-light")).toHaveValue("low");
  await expect(page.locator("#img-status")).toContainText("LOW SUN", { timeout: 20_000 });
  await step("Radar");
  await expect(page.locator("#img-tab-sar")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#img-sensor-fov")).toBeHidden();
  await page.locator("#close-story").click();
  await expect(story).toBeHidden();
});

test("the lunar demo's card goes to the flight's moments, and leaves with the demo", async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await page.locator("#getting-started").getByRole("button", { name: "Lunar free return" }).click();
  const story = page.locator("#story");
  await expect(story).toContainText("around the Moon and home", { timeout: 20_000 });
  for (const [name, time, rate] of [["Launch", "2027-03-03 22:4", "10"], ["Behind the Moon", "2027-03-06 19:5", "60"], ["Splashdown", "2027-03-16 01:1", "10"]] as const) {
    await story.getByRole("button", { name }).click();
    await expect(page.locator("#sim-time")).toContainText(time);
    await expect(page.locator("#time-rate")).toHaveValue(rate);
    await expect(page.locator("#playback-state")).toHaveText("Playing");
  }
  await page.locator('[data-action="scenario-default"]').first().evaluate((node: HTMLElement) => node.click());
  await expect(story).toBeHidden();
});

test("the imagery window opens on what the selected satellite's sensor sees, all of it", async ({ page }) => {
  await page.route(/^https:/, route => route.abort());
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await page.getByRole("button", { name: "Imagery", exact: true }).click();
  await expect(page.locator("#img-opt-sat option:checked")).toHaveText("Sat-1");
  await expect(page.locator("#img-target")).toHaveValue("imaging:boresight:sensor-1");
  await expect(page.locator("#img-sensor-fov")).toBeChecked();
  await expect(page.locator("#img-size")).toBeDisabled();
});
