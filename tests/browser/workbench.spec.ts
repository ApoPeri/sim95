import { expect, test, type Page } from "@playwright/test";
import { EARTH_MU_M3_S2, EARTH_ROTATION_RAD_S } from "../../src/core/constants.ts";
import { createDefaultMission, simulateMission } from "../../src/core/scenario/mission.ts";
import { observeGroundStation } from "../../src/core/environment/observation.ts";
import { PINNED_EPOCH_ISO, pauseAtStart, pinWallClock } from "./fixtures.ts";

async function openSatellite(page: Page): Promise<void> {
  await page.locator("#object-tree .tree-item").filter({ hasText: "Sat-3" }).first().click();
  await expect(page.locator("#props-satellite")).toBeVisible();
  await expect.poll(async () => {
    const eci = await page.locator("#canvas-container").getAttribute("data-eci");
    return eci ? Math.hypot(...JSON.parse(eci).positionM) : 0;
  }).toBeLessThan(8e6);
}
async function action(page: Page, menu: string, name: string): Promise<void> {
  await page.locator(`[data-menu="${menu}"]`).click();
  await page.locator(`[data-menu="${menu}"] [data-action="${name}"]`).click();
}
async function boot(page: Page): Promise<void> {
  await pinWallClock(page);
  await page.goto("/");
  await pauseAtStart(page);
  await expect(page.locator("#sim-time")).toHaveAttribute("datetime", PINNED_EPOCH_ISO);
}

test("original desktop shell boots locally with working WebGL and a known physical state", async ({ page, baseURL }) => {
  const errors: string[] = [];
  const externalRequests: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await page.route("**/*", async route => {
    if (!route.request().url().startsWith(`${baseURL}/`) && !route.request().url().startsWith("data:")) {
      externalRequests.push(route.request().url());
      await route.abort();
    } else await route.continue();
  });
  await boot(page);
  await expect(page.locator("#main-window > .window-titlebar .title")).toContainText("Old Reliable");
  expect(await page.locator(".panel-tab").allTextContents()).toEqual(["Properties", "Network", "Analysis", "Trails", "Report"]);
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await expect(page.locator("#viewer-error")).toBeHidden();
  const observation = JSON.parse((await page.locator("#canvas-container").getAttribute("data-observation"))!);
  const mission = createDefaultMission(Date.parse(PINNED_EPOCH_ISO) / 1000);
  const expected = observeGroundStation(mission.stations[0]!.position, simulateMission(mission, mission.epochUnixS).satellites[0]!.ecef);
  expect(observation.rangeM).toBeCloseTo(expected.rangeM, 3);
  expect(observation.elevationRad).toBeCloseTo(expected.elevationRad, 9);
  expect(observation.visible).toBe(expected.visible);
  const left = (await page.locator("#sidebar-pane").boundingBox())!;
  const view = (await page.locator("#viewport-pane").boundingBox())!;
  const right = (await page.locator("#props-pane").boundingBox())!;
  expect(left.width).toBe(212);
  expect(right.width).toBe(300);
  expect(left.x + left.width).toBeLessThan(view.x);
  expect(view.x + view.width).toBeLessThan(right.x);
  expect(await page.locator(".orbit-canvas").evaluate((canvas: HTMLCanvasElement) => {
    const gl = canvas.getContext("webgl2");
    return gl !== null && !gl.isContextLost() && gl.drawingBufferWidth > 0;
  })).toBe(true);
  expect(errors).toEqual([]);
  expect(externalRequests).toEqual([]);
});

test("original tabs and ECI/ECEF axes commands preserve the physical state", async ({ page }) => {
  await boot(page);
  const viewport = page.locator("#canvas-container");
  const before = await viewport.getAttribute("data-eci");
  const observation = await viewport.getAttribute("data-observation");
  for (const tab of ["links", "analysis", "coord", "report", "properties"]) {
    await page.locator(`[data-tab="${tab}"]`).click();
    await expect(page.locator(`#tab-${tab}`)).toBeVisible();
  }
  await action(page, "view", "view-eci");
  await action(page, "view", "view-ecef");
  expect(await viewport.getAttribute("data-eci")).toBe(before);
  expect(await viewport.getAttribute("data-observation")).toBe(observation);
});

test("forward, pause, reverse, rate, and reset use the explicit simulation clock", async ({ page }) => {
  await boot(page);
  await page.locator("#time-rate").fill("1000");
  await page.locator("#time-rate").press("Tab");
  await page.locator("#btn-play").click();
  await expect(page.locator("#sim-time")).not.toHaveAttribute("datetime", PINNED_EPOCH_ISO);
  await page.locator("#btn-pause").click();
  const paused = await page.locator("#sim-time").getAttribute("datetime");
  await expect(page.locator("#btn-pause")).toHaveAttribute("aria-pressed", "true");
  await action(page, "view", "view-reset");
  await expect(page.locator("#sim-time")).toHaveAttribute("datetime", paused!);
  await page.locator("#btn-reset").click();
  await page.locator("#btn-reverse").click();
  await expect.poll(async () => Date.parse((await page.locator("#sim-time").getAttribute("datetime"))!)).toBeLessThan(Date.parse("2000-01-01T12:00:00Z"));
  await page.locator("#btn-reset").click();
  await expect(page.locator("#sim-time")).toHaveAttribute("datetime", PINNED_EPOCH_ISO);
});

test("a satellite edit is atomic and undo restores the previous orbit", async ({ page }) => {
  await boot(page);
  await openSatellite(page);
  const before = await page.locator("#canvas-container").getAttribute("data-eci");
  await page.locator("#prop-ecc").fill("0.5");
  await expect(page.locator("#orbit-feedback")).toContainText("Raise the semi-major axis");
  await expect(page.locator("#prop-ecc")).toHaveAttribute("aria-invalid", "true");
  await page.keyboard.press("Tab");
  await expect(page.locator("#classic-status")).toContainText("periapsis");
  expect(await page.locator("#canvas-container").getAttribute("data-eci")).toBe(before);
  await page.locator("#prop-ecc").fill("0.001");
  await expect(page.locator("#orbit-feedback")).toBeHidden();
  await page.locator("#prop-sma").fill("7200");
  await page.keyboard.press("Tab");
  await expect(page.locator("#canvas-container")).not.toHaveAttribute("data-eci", before!);
  await action(page, "edit", "undo");
  await expect(page.locator("#canvas-container")).toHaveAttribute("data-eci", before!);
  await expect(page.locator("#prop-sma")).toHaveValue("7000");
  await action(page, "edit", "redo");
  await expect(page.locator("#prop-sma")).toHaveValue("7200");
});

test("geostationary edit retains near-zero Earth-fixed velocity", async ({ page }) => {
  await boot(page);
  await openSatellite(page);
  const radiusKm = Math.cbrt(EARTH_MU_M3_S2 / EARTH_ROTATION_RAD_S ** 2) / 1000;
  await page.locator("#prop-sma").fill(String(radiusKm));
  await page.locator("#prop-ecc").fill("0");
  await page.locator("#prop-inc").fill("0");
  await page.locator("#prop-propagator").selectOption("twoBody");
  await page.keyboard.press("Tab");
  await expect.poll(async () => {
    const state = JSON.parse((await page.locator("#canvas-container").getAttribute("data-ecef"))!);
    return Math.hypot(...state.velocityMps);
  }).toBeLessThan(1e-8);
  const initial = JSON.parse((await page.locator("#canvas-container").getAttribute("data-ecef"))!);
  await page.locator("#time-rate").fill("36000");
  await page.locator("#time-rate").press("Tab");
  await page.locator("#btn-play").click();
  await expect(page.locator("#sim-time")).not.toHaveAttribute("datetime", PINNED_EPOCH_ISO);
  await page.locator("#btn-pause").click();
  const after = JSON.parse((await page.locator("#canvas-container").getAttribute("data-ecef"))!);
  for (let index = 0; index < 3; index++) expect(after.positionM[index]).toBeCloseTo(initial.positionM[index], 2);
});

test("save/open validates JSON before replacing the scenario and reads epochs as UTC", async ({ page }) => {
  await boot(page);
  const downloadEvent = page.waitForEvent("download");
  await action(page, "file", "save");
  expect((await downloadEvent).suggestedFilename()).toMatch(/^[a-z0-9-]+\.json$/);
  await page.locator("#scenario-file").setInputFiles({ name: "bad.json", mimeType: "application/json", buffer: Buffer.from('{"version":99}') });
  await expect(page.locator("#classic-status")).toContainText("Import rejected");
  await expect(page.locator("#sim-time")).toHaveAttribute("datetime", PINNED_EPOCH_ISO);
  const mission = createDefaultMission();
  const epochUnixS = Date.parse("2026-01-02T03:04:05Z") / 1000;
  const loaded = { ...mission, name: "Loaded mission", epochUnixS, satellites: mission.satellites.map(sat => ({ ...sat, orbit: { ...sat.orbit, epochUnixS } })) };
  await page.locator("#scenario-file").setInputFiles({ name: "mission.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(loaded)) });
  await expect(page.locator("#sim-time")).toHaveAttribute("datetime", "2026-01-02T03:04:05.000Z");
  await expect(page.locator(".window-titlebar .title").first()).toContainText("Loaded mission");
  await openSatellite(page);
  await expect(page.locator("#prop-epoch")).toHaveValue(/2026-01-02T03:04:05/);
});

test("static assets work under a subdirectory without remote legacy dependencies", async ({ page, baseURL }) => {
  const errors: string[] = [];
  const paths: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const textures: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (["script", "stylesheet"].includes(request.resourceType())) paths.push(path);
    if (path.includes("/textures/")) textures.push(path);
  });
  await page.route(`${baseURL}/nested/**`, async route => {
    await route.fulfill({ response: await route.fetch({ url: route.request().url().replace("/nested/", "/") }) });
  });
  await pinWallClock(page);
  await page.goto("/nested/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await pauseAtStart(page);
  await expect(page.locator("#sim-time")).toHaveAttribute("datetime", PINNED_EPOCH_ISO);
  expect(paths.length).toBeGreaterThan(0);
  expect(paths.every(path => path.startsWith("/nested/assets/"))).toBe(true);
  // Earth and Moon maps too: a site that hosts the simulator under /sim95/ must get them from there.
  await expect.poll(() => textures.filter(path => path.includes("earth-day")).length, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(textures.filter(path => !path.startsWith("/nested/textures/"))).toEqual([]);
  expect(errors).toEqual([]);
});

for (const failure of ["download", "webgl"] as const) {
  test(`${failure} failure leaves original editing and clock controls usable`, async ({ page }) => {
    if (failure === "download") await page.route("**/assets/viewer-*.js", route => route.abort());
    else await page.addInitScript(() => {
      const original = HTMLCanvasElement.prototype.getContext;
      Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
        value(this: HTMLCanvasElement, id: string, ...args: unknown[]) { return id.startsWith("webgl") ? null : Reflect.apply(original, this, [id, ...args]); },
      });
    });
    await boot(page);
    await expect(page.locator("#viewer-error")).toContainText("Telemetry");
    await openSatellite(page);
    await page.locator("#prop-sma").fill("7200");
    await page.keyboard.press("Tab");
    await page.locator("#btn-play").click();
    await expect(page.locator("#sim-time")).not.toHaveAttribute("datetime", PINNED_EPOCH_ISO);
  });
}

test("BFCache and visibility lifecycle preserve controls without background time jumps", async ({ page }) => {
  await boot(page);
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await page.locator("#btn-play").click();
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("#classic-status")).toContainText("tab hidden");
  await expect(page.locator("#btn-pause")).toHaveAttribute("aria-pressed", "true");
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("#classic-status")).toContainText("press Play to resume");
  await page.locator("#btn-reset").click();
  await expect(page.locator("#sim-time")).toHaveAttribute("datetime", PINNED_EPOCH_ISO);
});

test("original split panes can be resized and narrow layouts remain accessible", async ({ page }) => {
  await boot(page);
  const handle = (await page.locator("#left-resizer").boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 30);
  await page.mouse.down();
  await page.mouse.move(handle.x + 60, handle.y + 30);
  await page.mouse.up();
  expect((await page.locator("#sidebar-pane").boundingBox())!.width).toBeGreaterThan(220);
  await page.setViewportSize({ width: 390, height: 844 });
  await openSatellite(page);
  await page.locator("#prop-ma").scrollIntoViewIfNeeded();
  await expect(page.locator("#prop-ma")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("search reaches collapsed objects and focus mode restores the chosen panes", async ({ page }) => {
  await boot(page);
  await page.locator('[data-key="group-1"] .tree-expander').click();
  const search = page.locator("#object-search");
  await search.fill("satellite-3");
  await search.press("Enter");
  await expect(page.locator("#prop-id-display")).toHaveText("satellite-3");
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await page.locator("#btn-toggle-properties").click();
  await page.keyboard.press("f");
  await expect(page.locator("#sidebar-pane")).toBeHidden();
  await page.locator("#btn-play").click();
  await expect(page.locator("#playback-state")).toHaveText("Playing");
  await page.keyboard.press("Escape");
  await expect(page.locator("#sidebar-pane")).toBeVisible();
  await expect(page.locator("#props-pane")).toBeHidden();
  await page.locator("#btn-toggle-properties").click();
  await expect(page.locator("#props-pane")).toBeVisible();
});

test("Fit All frames the demo and maneuver previews never modify the plan", async ({ page }) => {
  await boot(page);
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  const distance = () => page.evaluate(() => Math.hypot(...(window as unknown as { __viewer: { captureCamera(): { position: number[] } } }).__viewer.captureCamera().position));
  const close = await distance();
  await page.locator("#btn-fit-scene").click();
  await expect.poll(distance).toBeGreaterThan(close * 2);
  await expect(page.locator("#mnv-guidance")).toContainText("10.0 m/s");
  await page.locator("#mnv-dv-t").fill("500");
  await expect(page.locator("#mnv-guidance")).toContainText("Not feasible");
  await page.locator("#mnv-kind").selectOption("lunarTransfer");
  await expect(page.locator("#mnv-guidance")).toContainText("Typical thrust time");
  await expect(page.locator("#btn-mnv-apply-fix")).toBeVisible();
  await expect(page.locator("#mnv-list")).toContainText("No maneuvers planned");
  await expect(page.locator("#prop-none")).toBeVisible();
});
