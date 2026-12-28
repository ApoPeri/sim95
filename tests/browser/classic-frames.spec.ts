import { expect, test, type Page } from "@playwright/test";
import { pinWallClock } from "./fixtures.ts";

// Start without a remembered choice to exercise first launch.
test.use({ storageState: { cookies: [], origins: [] } });

const EOP_URL = "https://celestrak.org/SpaceData/EOP-All.csv";
const EOP_CSV = [
  "DATE,MJD,X,Y,UT1-UTC,LOD,DPSI,DEPS,DX,DY,DAT,DATA_TYPE",
  "1999-12-31,51543,0.043,0.378,0.3555,0.0010,-0.050,-0.002,0,0,32,O",
  "2000-01-01,51544,0.043,0.378,0.3554,0.0010,-0.050,-0.002,0,0,32,O",
  "2000-01-02,51545,0.043,0.379,0.3544,0.0010,-0.050,-0.002,0,0,32,O",
  "2000-01-03,51546,0.043,0.379,0.3534,0.0010,-0.050,-0.002,0,0,32,P",
].join("\n");

async function serveEop(page: Page): Promise<{ count: number }> {
  const requests = { count: 0 };
  await page.route(EOP_URL, route => { requests.count++; return route.fulfill({ status: 200, contentType: "text/csv", body: EOP_CSV }); });
  return requests;
}

test.beforeEach(async ({ page }) => {
  await pinWallClock(page);
  await page.addInitScript(() => { try { localStorage.setItem("sim95.detailLevel", "advanced"); } catch { /* opaque origin */ } });
});

test("first launch is non-blocking and the dismissed guide can be reopened from Help", async ({ page }) => {
  await page.goto("/");
  const modal = page.locator("#frames-modal");
  await expect(modal).toBeHidden();
  await expect(page.locator("#getting-started")).toBeVisible();
  await page.locator("#btn-pause").click();
  await page.locator("#close-start").click();
  await page.reload();
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await expect(page.locator("#getting-started")).toBeHidden();
  await page.locator('[data-menu="help"]').click();
  await page.locator('[data-action="getting-started"]').click();
  await page.locator('[data-menu="view"]').click();
  await page.locator('[data-menu="view"] [data-action="frames-settings"]').click();
  await expect(modal).toBeVisible();
  await expect(modal).toContainText("Frames & Propagator");
  await page.locator("#frames-modal-remember").check();
  await page.locator("#frames-apply").click();
  await expect(modal).toBeHidden();
  await expect(page.locator("#frames-status")).toContainText("simplified ECI/ECEF");
  await page.reload();
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await expect(modal).toBeHidden();
});

test("accepting downloads the EOP table, switches to GCRF/ITRF and reuses the cached table", async ({ page }) => {
  const requests = await serveEop(page);
  await page.goto("/");
  await page.locator('[data-menu="view"]').click();
  await page.locator('[data-menu="view"] [data-action="frames-settings"]').click();
  await page.locator("#frames-modal-remember").check();
  await page.locator("#frames-advanced").check();
  await page.locator("#frames-apply").click();
  await expect(page.locator("#frames-modal")).toBeHidden();
  await expect(page.locator("#frames-status")).toContainText("GCRF/ITRF (IAU-76/FK5)");
  await expect(page.locator("#classic-status")).toContainText("Advanced frames on");
  expect(requests.count).toBe(1);

  // Remembered: the next launch enables advanced frames from the cache without prompting.
  await page.reload();
  await expect(page.locator("#frames-status")).toContainText("GCRF/ITRF");
  await expect(page.locator("#frames-modal")).toBeHidden();
  expect(requests.count).toBe(1);

  // View > Frames & Propagator… switches back.
  await page.locator('[data-menu="view"]').click();
  await page.locator('[data-menu="view"] [data-action="frames-settings"]').click();
  await expect(page.locator("#frames-modal")).toContainText("On. EOP 1999-12-31 to 2000-01-03");
  await page.locator("#frames-simplified").check();
  await page.locator("#frames-apply").click();
  await expect(page.locator("#frames-status")).toContainText("simplified ECI/ECEF");
});

test("a failed download keeps the simplified frames and explains why", async ({ page }) => {
  await page.route(EOP_URL, route => route.abort("internetdisconnected"));
  await page.goto("/");
  await page.locator('[data-menu="view"]').click();
  await page.locator('[data-menu="view"] [data-action="frames-settings"]').click();
  await page.locator("#frames-advanced").check();
  await page.locator("#frames-apply").click();
  await expect(page.locator("#frames-modal-status")).toContainText("Could not load the tables");
  await expect(page.locator("#frames-modal")).toBeVisible();
  await expect(page.locator("#frames-status")).toContainText("simplified ECI/ECEF");
});

test("the same dialog switches every orbit-propagated satellite's propagator", async ({ page }) => {
  await serveEop(page);
  await page.goto("/");
  await page.locator('[data-menu="view"]').click();
  await page.locator('[data-menu="view"] [data-action="frames-settings"]').click();
  // The propagator is under the expandable current selection.
  await page.locator("#frames-details summary").click();
  const select = page.locator("#frames-propagator");
  await expect(select).toHaveValue("j2");
  await expect(page.locator("#frames-modal-warning")).toBeHidden();
  await select.selectOption("numerical");
  await expect(page.locator("#frames-modal-warning")).toContainText("Numerical slows playback");
  await page.locator("#frames-apply").click();
  await expect(page.locator("#frames-modal")).toBeHidden();
  await expect(page.locator("#classic-status")).toContainText("Propagator set to Numerical");
  await page.locator('[data-menu="view"]').click();
  await page.locator('[data-menu="view"] [data-action="frames-settings"]').click();
  await expect(select).toHaveValue("numerical");
});

test("Simple and Advanced each pick a propagator, which applies to the mission", async ({ page }) => {
  await serveEop(page);
  await page.goto("/");
  await page.locator('[data-menu="view"]').click();
  await page.locator('[data-menu="view"] [data-action="frames-settings"]').click();
  await page.locator("#frames-details summary").click();
  const select = page.locator("#frames-propagator");
  await expect(select).toHaveValue("j2");
  await page.locator("#frames-advanced").check();
  await expect(select).toHaveValue("numerical");
  await expect(page.locator("#frames-summary")).toHaveText("Advanced frames · Numerical RKF7(8), EGM96");
  await page.locator("#frames-simplified").check();
  await expect(select).toHaveValue("j2");
  await page.locator("#frames-advanced").check();
  await page.locator("#frames-apply").click();
  await expect(page.locator("#frames-modal")).toBeHidden();
  await expect(page.locator("#frames-status")).toContainText("GCRF/ITRF");
  await page.locator('[data-menu="view"]').click();
  await page.locator('[data-menu="view"] [data-action="frames-settings"]').click();
  await expect(select).toHaveValue("numerical");
});
