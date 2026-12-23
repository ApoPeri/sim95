import { expect, test, type Page } from "@playwright/test";

// The trail is one instance per piece, so its instance count says how much is drawn.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const counts = (page: Page) => page.evaluate(() => { const viewer = (window as any).__viewer; return { body: viewer.eciTrail.geometry.instanceCount as number, ends: viewer.eciTrailEnds.geometry.drawRange.count as number }; });

test("trails are drawn for the selected satellite or all of them, joined to each vehicle every frame", async ({ page }) => {
  // The comms example: 28 satellites, starting at an off-grid time so the head piece is drawn.
  await page.goto("/?embed=1&scenario=scenarios/multi-source-comms.json&t=1001&select=mesh-sat-1&play=0");
  await page.waitForFunction(() => (window as unknown as { __viewer?: unknown }).__viewer, null, { timeout: 20_000 });
  await page.evaluate(() => {
    const set = (id: string, value: string | boolean) => {
      const element = document.getElementById(id) as HTMLInputElement | HTMLSelectElement;
      if (element instanceof HTMLInputElement && element.type === "checkbox") element.checked = value as boolean; else element.value = String(value);
      element.dispatchEvent(new Event(element instanceof HTMLSelectElement || (element as HTMLInputElement).type === "checkbox" ? "change" : "input"));
    };
    set("coord-eci-trail-revs", "1");
    set("coord-show-eci-trail", true);
  });
  await expect.poll(async () => (await counts(page)).body, { timeout: 10_000 }).toBeGreaterThan(100);
  const one = await counts(page);
  expect(one.ends).toBe(4); // two pieces, start and head
  await page.evaluate(() => { const scope = document.getElementById("coord-trail-scope") as HTMLSelectElement; scope.value = "all"; scope.dispatchEvent(new Event("change")); });
  await expect.poll(async () => (await counts(page)).body, { timeout: 10_000 }).toBeGreaterThan(one.body * 20);
  // Every trail joined at both ends once its cells have filled in.
  await expect.poll(async () => (await counts(page)).ends, { timeout: 10_000 }).toBeGreaterThanOrEqual(4 * 27);
});
