import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
});

const focused = (page: import("@playwright/test").Page) => page.evaluate(() => document.activeElement?.id || document.activeElement?.textContent?.trim() || document.activeElement?.tagName);

test("the menus follow the arrow keys, and a window opened from one gives the focus back", async ({ page }) => {
  const help = page.locator('.menu-item[data-menu="help"]');
  await help.focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator('.menu-item[data-menu="file"]')).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(help).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(help).toHaveClass(/open/);
  const first = await focused(page);
  await page.keyboard.press("ArrowDown");
  expect(await focused(page)).not.toBe(first);
  await page.keyboard.press("Home");
  expect(await focused(page)).toBe(first);
  await page.keyboard.press("Escape");
  await expect(help).not.toHaveClass(/open/);
  await expect(help).toBeFocused();

  await page.keyboard.press("ArrowDown");
  await page.locator('.menu-dropdown-item[data-action="help-shortcuts"]').focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#shortcuts-modal")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#shortcuts-modal")).toBeHidden();
  await expect(help).toBeFocused();
});

test("a window starts at its first field, keeps Tab inside, moves by its title bar and stays when a drag ends beside it", async ({ page }) => {
  await page.evaluate(() => document.querySelector<HTMLElement>('[data-action="open-imaging"]')!.click());
  const modal = page.locator("#imaging-modal"), frame = modal.locator("> .window"), bar = frame.locator("> .window-titlebar > span");
  await expect(modal).toBeVisible();
  await expect(page.locator("#img-tab-optical")).toBeFocused();
  for (let k = 0; k < 4; k += 1) await page.keyboard.press("Shift+Tab");
  expect(await page.evaluate(() => document.getElementById("imaging-modal")!.contains(document.activeElement))).toBe(true);

  const before = (await frame.boundingBox())!, grip = (await bar.boundingBox())!;
  const drag = async (dx: number, dy: number) => {
    const at = (await bar.boundingBox())!;
    await page.mouse.move(at.x + 10, at.y + 5); await page.mouse.down();
    await page.mouse.move(at.x + 10 + dx, at.y + 5 + dy, { steps: 4 }); await page.mouse.up();
  };
  expect(grip.y).toBeGreaterThanOrEqual(before.y);
  await drag(-60, 20);
  const after = (await frame.boundingBox())!;
  expect(after.x - before.x).toBeCloseTo(-60, 0);
  expect(after.y - before.y).toBeCloseTo(20, 0);
  await drag(0, -3000);
  expect((await frame.boundingBox())!.y).toBeGreaterThanOrEqual(0);

  const width = page.locator("#img-size"), field = (await width.boundingBox())!;
  await page.mouse.move(field.x + 5, field.y + 5); await page.mouse.down();
  await page.mouse.move(4, 600, { steps: 3 }); await page.mouse.up();
  await expect(modal).toBeVisible();
  await page.mouse.click(4, 600);
  await expect(modal).toBeHidden();
});

test("Escape closes the newest window only", async ({ page }) => {
  await page.evaluate(() => { for (const name of ["open-imaging", "help-shortcuts"]) document.querySelector<HTMLElement>(`[data-action="${name}"]`)!.click(); });
  await expect(page.locator("#shortcuts-modal")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#shortcuts-modal")).toBeHidden();
  await expect(page.locator("#imaging-modal")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#imaging-modal")).toBeHidden();
});

test("every field has a name, and clicking its label goes to it", async ({ page }) => {
  const unnamed = await page.evaluate(() => [...document.querySelectorAll<HTMLInputElement>("input:not([type=hidden]), select, textarea")]
    .filter(field => !field.hidden && field.style.display !== "none" && !(field.ariaLabel || field.title || field.labels?.length || field.placeholder)).map(field => field.id || field.outerHTML.slice(0, 80)));
  expect(unnamed).toEqual([]);
  const missing = await page.evaluate(() => [...document.querySelectorAll<HTMLLabelElement>("label[for]")].filter(label => !document.getElementById(label.htmlFor)).map(label => label.htmlFor));
  expect(missing).toEqual([]);
  await page.evaluate(() => document.querySelector<HTMLElement>('[data-action="add-target"]')!.click());
  await page.getByText("Latitude (deg):", { exact: true }).first().click();
  await expect(page.locator("#prop-lat")).toBeFocused();
});
