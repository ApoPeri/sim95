import { expect, test, type Page } from "@playwright/test";

const viewMenu = async (page: Page, action: string): Promise<void> => {
  await page.locator('[data-menu="view"]').click();
  await page.locator(`[data-menu="view"] [data-action="${action}"]`).click();
};

test("Share copies a link that opens the same scene, also pasted over an open page", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await page.locator('[data-menu="scenarios"]').click();
  await page.locator('[data-action="scenario:leo-imaging-passes.json"]').first().click();
  await expect(page).toHaveTitle(/LEO imaging passes/);
  await page.locator("#btn-pause").click();
  await page.locator("#time-rate").fill("25");
  await page.locator("#time-rate").blur();
  const time = await page.locator("#sim-time").textContent();
  await page.locator("#btn-share").click();
  await expect(page.locator("#btn-share")).toHaveText("Copied");
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(link).toContain("#scenario=");
  // Over the page that is open: only the fragment changes.
  await page.goto("/");
  await expect(page).toHaveTitle(/Demo/);
  await page.evaluate(url => { location.href = url; }, link);
  await expect(page).toHaveTitle("Old Reliable - [LEO imaging passes]", { timeout: 20_000 });
  await expect(page.locator("#time-rate")).toHaveValue("25");
  await expect(page.locator("#sim-time")).toHaveText(time!);
  await expect(page.locator("#playback-state")).toHaveText("Paused");
});

test("desktop icons are off until switched on, open missions, step aside for a maximized window, and are remembered", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  const icons = page.locator("#desktop button");
  await expect(icons).toHaveCount(7);
  await expect(icons.first()).toBeHidden();
  await viewMenu(page, "toggle-desktop-icons");
  await expect(icons.first()).toBeVisible();
  await icons.filter({ hasText: "Lunar Free Return" }).click();
  await expect(page).toHaveTitle(/Demo/);
  await icons.filter({ hasText: "Lunar Free Return" }).dblclick();
  await expect(page).toHaveTitle(/Free return/);
  await page.locator("#btn-window-maximize").click();
  await expect(icons.first()).toBeHidden();
  await viewMenu(page, "toggle-desktop-icons");
  await expect(icons.first()).toBeVisible();
  await viewMenu(page, "toggle-desktop-icons");
  await expect(icons.first()).toBeHidden();
  await page.reload();
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await expect(icons.first()).toBeHidden();
});

test("sounds are off until switched on, then chime and click", async ({ page }) => {
  await page.addInitScript(() => {
    const counts = { tones: 0, clicks: 0 };
    (window as unknown as { sounds: typeof counts }).sounds = counts;
    const tone = AudioContext.prototype.createOscillator, click = AudioContext.prototype.createBufferSource;
    AudioContext.prototype.createOscillator = function () { counts.tones += 1; return tone.call(this); };
    AudioContext.prototype.createBufferSource = function () { counts.clicks += 1; return click.call(this); };
  });
  const counts = () => page.evaluate(() => (window as unknown as { sounds: { tones: number; clicks: number } }).sounds);
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await page.locator("#btn-pause").click();
  await page.locator("#btn-play").click();
  expect(await counts()).toEqual({ tones: 0, clicks: 0 });
  await viewMenu(page, "toggle-sounds");
  expect((await counts()).tones).toBeGreaterThan(0);
  await page.locator("#btn-pause").click();
  expect((await counts()).clicks).toBe(1);
  await page.reload();
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  expect((await counts()).tones).toBe(0);
  await page.locator("#btn-pause").click();
  expect((await counts()).tones).toBeGreaterThan(0);
});

test("the screensaver starts from the menu or when idle, and waking it does nothing else", async ({ page }) => {
  await page.clock.install();
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  const saver = page.locator("#screensaver");
  await viewMenu(page, "start-screensaver");
  await expect(saver).toBeVisible();
  const state = await page.locator("#playback-state").textContent();
  await page.keyboard.press("Space");
  await expect(saver).toHaveCount(0);
  await expect(page.locator("#playback-state")).toHaveText(state!);
  await page.clock.fastForward("06:00");
  await expect(saver).toHaveCount(0);
  await viewMenu(page, "toggle-screensaver");
  await page.clock.fastForward("06:00");
  await expect(saver).toBeVisible();
});
