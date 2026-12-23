import type { Page } from "@playwright/test";

export const PINNED_EPOCH_ISO = "2000-01-01T12:00:00.000Z";

export async function pinWallClock(page: Page, iso = PINNED_EPOCH_ISO): Promise<void> {
  await page.addInitScript(fixedMs => { Date.now = () => fixedMs; }, Date.parse(iso));
}

/** Remembers "simplified frames" and the Advanced view for any origin so the launch prompt stays closed. */
export async function skipFramesPrompt(page: Page): Promise<void> {
  await page.addInitScript(() => { try { localStorage.setItem("sim95.frames", "simplified"); localStorage.setItem("sim95.detailLevel", "advanced"); } catch { /* opaque origin */ } });
}

export async function pauseAtStart(page: Page): Promise<void> {
  await page.locator("#btn-pause").click();
  await page.locator("#btn-reset").click();
}

/** Opens the toolbar's Layers dropdown (display checkboxes, map and sky) if it is closed. */
export async function openLayers(page: Page): Promise<void> {
  if (await page.locator("#layers-panel").isHidden()) await page.locator("#btn-layers").click();
}
