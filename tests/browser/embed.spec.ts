import { expect, test } from "@playwright/test";

test("a page embeds a scenario with the loader script and drives it by postMessage", async ({ page }) => {
  await page.goto("/embed-demo/");
  // The frame loads lazily, when it scrolls into view.
  await page.locator("#sim").scrollIntoViewIfNeeded();
  const frame = page.frameLocator("#sim iframe");
  // The frame loads the 3D view and the scenario; allow for a slow software-rendered start.
  await expect(frame.locator(".embed-title")).toHaveText("LEO imaging passes", { timeout: 20_000 });
  await expect(frame.locator(".orbit-canvas")).toBeVisible();
  // Only the view and the clock bar show; the scenario and its case come from the host page.
  await expect(frame.locator(".menubar")).toBeHidden();
  await expect(frame.locator(".properties-panel")).toBeHidden();
  await expect(frame.locator(".embed-title")).toHaveText("LEO imaging passes");
  await expect(frame.locator("#embed-case")).toHaveValue("baseline");
  await expect(page.locator("#sim-status")).toContainText("Baseline, 500 km · paused");

  // The host page's own buttons switch case through the controller.
  await page.locator("button[data-case=high]").click();
  await expect(frame.locator("#embed-case")).toHaveValue("high");
  await expect(page.locator("button[data-case=high]")).toHaveAttribute("aria-pressed", "true");

  // A "moment" sets case, clock, rate and camera, then plays.
  await page.locator("[data-moment]").nth(1).click();
  await expect(page.locator("#sim-status")).toContainText("T+0h 44m");
  await expect(page.locator("#sim-status")).toContainText("playing");
  await expect(frame.locator("#time-rate")).toHaveValue("5");
  await expect.poll(() => page.evaluate(() => (document.querySelector<HTMLIFrameElement>("#sim iframe")!.contentWindow as unknown as { __viewer: { followedId(): string | null } }).__viewer.followedId())).toBe("imaging-20-sat-9");

  // The frame's own controls work too, and report back to the host.
  await frame.locator("#embed-play").click();
  await expect(page.locator("#sim-status")).toContainText("paused");
  await frame.locator("#embed-case").selectOption("wide");
  await expect(page.locator("button[data-case=wide]")).toHaveAttribute("aria-pressed", "true");
});

test("a link opens a scenario in the full app at a case, time and camera", async ({ page }) => {
  await page.goto("/?scenario=scenarios/leo-imaging-passes.json&case=wide&t=32027&follow=imaging-20-sat-20");
  await expect(page).toHaveTitle("Old Reliable - [LEO imaging passes]", { timeout: 20_000 });
  await expect(page.locator(".menubar")).toBeVisible();
  await expect(page.locator("#sim-time")).toContainText("2026-03-01 08:53:47");
  await expect.poll(() => page.evaluate(() => (window as unknown as { __viewer: { followedId(): string | null } }).__viewer.followedId())).toBe("imaging-20-sat-20");
});

test("an embed that cannot load its scenario says why", async ({ page }) => {
  await page.goto("/?embed=1&scenario=scenarios/missing.json&rate=abc");
  await expect(page.locator(".embed-error")).toContainText("scenarios/missing.json", { timeout: 20_000 });
  await expect(page.locator(".menubar")).toBeHidden();
});

test("a page script can use element.sim95 straight after the element, below the loader", async ({ page, baseURL }) => {
  // The common order: loader in the head (or first), the element, then the page's own script.
  await page.route(`${baseURL}/host-order.html`, route => route.fulfill({ contentType: "text/html", body: `<!doctype html><html><head><script src="sim95-embed.js"></script></head><body>
<div id="sim" data-sim95-scenario="scenarios/sounding-rocket-tracking.json" data-case="far" data-height="400"></div>
<script>window.events = []; document.getElementById("sim").sim95.on("ready", state => window.events.push(state.activeCase));</script>
</body></html>` }));
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/host-order.html");
  await expect.poll(() => page.evaluate(() => (window as unknown as { events: string[] }).events), { timeout: 20_000 }).toEqual(["far"]);
  expect(errors).toEqual([]);
  // One frame, not one from the getter and another from the scan when parsing finished.
  await expect(page.locator("#sim iframe")).toHaveCount(1);
});
