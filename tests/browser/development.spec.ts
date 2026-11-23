import { expect, test } from "@playwright/test";
import { createServer } from "vite";
import { PINNED_EPOCH_ISO, pauseAtStart, pinWallClock, skipFramesPrompt } from "./fixtures.ts";

test("the development server resolves the shared source entry point and runs the app", async ({ page }) => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, open: false } });
  try {
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === "string") throw new Error("Development server has no TCP address");
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    await pinWallClock(page);
    await skipFramesPrompt(page);
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await expect(page.locator("#sim-time")).toHaveAttribute("data-running", "true");
    await pauseAtStart(page);
    await expect(page.locator("#sim-time")).toHaveAttribute("datetime", PINNED_EPOCH_ISO);
    await expect(page.locator(".orbit-canvas")).toBeVisible();
    await page.locator("#btn-play").click();
    await expect(page.locator("#sim-time")).not.toHaveAttribute("datetime", PINNED_EPOCH_ISO);
    await page.locator("#btn-reset").click();
    await expect(page.locator("#sim-time")).toHaveAttribute("datetime", PINNED_EPOCH_ISO);
    expect(errors).toEqual([]);
  } finally {
    await server.close();
  }
});
