import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { pauseAtStart } from "./fixtures.ts";

type Viewer = { filmState: { loaded: boolean; terrain: string }; canvas: HTMLCanvasElement };
const state = (page: Page): Promise<Viewer["filmState"]> => page.evaluate(() => { const { loaded, terrain } = (window as unknown as { __viewer: Viewer }).__viewer.filmState; return { loaded, terrain }; });

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await pauseAtStart(page);
  await page.locator('[data-menu="camera"]').click();
  await page.locator('[data-menu="camera"] [data-action="camera-editor"]').click();
});

test("the cinematic look is off, and its code is not loaded, until asked for", async ({ page }) => {
  for (const id of ["cinematic-film-light", "cinematic-lunar-terrain", "cinematic-music", "coord-show-moon-trail"]) await expect(page.locator(`#${id}`)).not.toBeChecked();
  await expect(page.locator("#cinematic-lunar-terrain")).toBeDisabled();
  expect(await state(page)).toEqual({ loaded: false, terrain: "none" });
  expect(await page.evaluate(() => performance.getEntriesByType("resource").some(entry => /film-light|recorder|score/.test(entry.name)))).toBe(false);
});

test("film light and lunar terrain load and draw, and can be switched off again", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", message => { if (message.type() === "error" && !message.text().includes("404")) errors.push(message.text()); });
  await page.locator("#cinematic-film-light").check();
  await expect.poll(async () => (await state(page)).loaded).toBe(true);
  await page.locator("#cinematic-lunar-terrain").check();
  await expect.poll(async () => (await state(page)).terrain, { timeout: 25_000 }).toBe("ready");
  await page.locator("#cinematic-film-light").uncheck();
  await expect(page.locator("#cinematic-lunar-terrain")).toBeDisabled();
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  expect(errors).toEqual([]);
});

test("the view is recorded to an MP4 file of the size and length asked for", async ({ page }) => {
  await page.locator("#record-size").selectOption("1280x720");
  await page.locator("#record-blur").selectOption("4");
  await page.locator("#record-length").fill("1");
  const saved = page.waitForEvent("download", { timeout: 25_000 });
  await page.locator("#btn-record-video").click();
  const file = await saved;
  expect(file.suggestedFilename()).toMatch(/-720p\.mp4$/);
  const data = await readFile((await file.path())!);
  expect(data.toString("latin1", 4, 8)).toBe("ftyp");
  // The browser itself can play it.
  const video = await page.evaluate(async base64 => {
    const element = document.createElement("video");
    element.src = URL.createObjectURL(new Blob([Uint8Array.from(atob(base64), character => character.charCodeAt(0))], { type: "video/mp4" }));
    await new Promise((resolve, reject) => { element.onloadeddata = resolve; element.onerror = () => reject(new Error(element.error?.message)); });
    return { width: element.videoWidth, height: element.videoHeight, seconds: element.duration };
  }, data.toString("base64"));
  expect(video).toEqual({ width: 1280, height: 720, seconds: 1 });
  // The view goes back to the page's own size.
  await expect(page.locator("#btn-record-video")).toHaveText("Record...");
  const size = await page.evaluate(() => { const { canvas } = (window as unknown as { __viewer: Viewer }).__viewer; return Math.abs(canvas.width / canvas.height - canvas.clientWidth / canvas.clientHeight); });
  expect(size).toBeLessThan(0.01);
});

test("a recording can be stopped, and saves nothing", async ({ page }) => {
  await page.locator("#record-length").fill("600");
  await page.locator("#btn-record-video").click();
  await expect(page.locator("#record-status")).toContainText("Recording frame", { timeout: 20_000 });
  await page.locator("#btn-record-video").click();
  await expect(page.locator("#record-status")).toHaveText("Recording stopped. Nothing was saved.");
  await expect(page.locator("#btn-record-video")).toHaveText("Record...");
});
