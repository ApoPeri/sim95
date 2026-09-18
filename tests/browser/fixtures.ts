import type { Page } from "@playwright/test";

export const PINNED_EPOCH_ISO = "2000-01-01T12:00:00.000Z";

export async function pinWallClock(page: Page, iso = PINNED_EPOCH_ISO): Promise<void> {
  await page.addInitScript(fixedMs => { Date.now = () => fixedMs; }, Date.parse(iso));
}

export async function pauseAtStart(page: Page): Promise<void> {
  await page.locator("#btn-pause").click();
  await page.locator("#btn-reset").click();
}
