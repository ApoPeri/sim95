import { expect, test } from "@playwright/test";
import { openLayers, pauseAtStart, pinWallClock, skipFramesPrompt } from "./fixtures.ts";

interface GroundViewState { readonly kind: string; readonly id: string; readonly azimuthDeg: number; readonly elevationDeg: number; readonly fovDeg: number; readonly trackId: string | null }
interface ViewerHandle {
  groundViewState(): GroundViewState | null;
  skyDaylight(): number;
}

test("ground view looks up from the selected site, and the sky follows the Sky setting", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await skipFramesPrompt(page);
  // 18:00 UTC: mid-afternoon in Atlanta, the demo's first ground target.
  await pinWallClock(page, "2000-01-01T18:00:00.000Z");
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await pauseAtStart(page);

  const viewer = (): Promise<{ state: GroundViewState | null; daylight: number; hud: string | null }> => page.evaluate(() => {
    const handle = (window as unknown as { __viewer: ViewerHandle }).__viewer;
    return { state: handle.groundViewState(), daylight: handle.skyDaylight(), hud: document.querySelector(".ground-view-hud")?.textContent ?? null };
  });
  const sky = async (mode: string): Promise<void> => {
    await openLayers(page);
    await page.locator("#sky-mode").selectOption(mode);
  };

  // From orbit the automatic sky is the star field.
  await expect.poll(async () => (await viewer()).daylight).toBe(0);

  await page.evaluate(() => document.querySelector<HTMLElement>('[data-action="view-ground"]')!.click());
  await expect.poll(async () => (await viewer()).state?.kind).toBe("station");
  const entered = await viewer();
  expect(entered.state?.trackId).not.toBeNull();
  // The HUD is drawn on the frame after the view changes, so wait for its text.
  await expect.poll(async () => (await viewer()).hud).toContain("Ground view");
  // Daytime at the site: the automatic sky lights up.
  await expect.poll(async () => (await viewer()).daylight).toBeGreaterThan(0.9);

  await sky("night");
  await expect.poll(async () => (await viewer()).daylight).toBe(0);
  await sky("day");
  await expect.poll(async () => (await viewer()).daylight).toBe(1);

  // Dragging looks round and lets go of the tracked satellite.
  const canvas = page.locator(".orbit-canvas");
  const box = (await canvas.boundingBox())!;
  const before = (await viewer()).state!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 120, box.y + box.height / 2 + 40, { steps: 6 });
  await page.mouse.up();
  const dragged = (await viewer()).state!;
  expect(dragged.trackId).toBeNull();
  expect(Math.abs(dragged.azimuthDeg - before.azimuthDeg)).toBeGreaterThan(5);

  // Scrolling narrows the field of view.
  await page.mouse.wheel(0, -300);
  await expect.poll(async () => (await viewer()).state!.fovDeg).toBeLessThan(dragged.fovDeg);

  await page.keyboard.press("Escape");
  await expect.poll(async () => (await viewer()).state).toBeNull();
  expect((await viewer()).hud).toBeNull();
  expect(errors).toEqual([]);
});
