import { expect, test } from "@playwright/test";

test("the title-bar buttons work: maximize persists, minimize enters Focus mode, close asks only about unsaved changes", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  const left = async (): Promise<number> => (await page.locator("#main-window").boundingBox())!.x;
  expect(await left()).toBeGreaterThan(0);
  await page.locator("#btn-window-maximize").click();
  expect(await left()).toBe(0);
  await page.reload();
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  expect(await left()).toBe(0);
  await expect(page.locator("#btn-window-maximize")).toHaveAttribute("aria-label", "Restore");
  await page.locator("#main-window > .window-titlebar .title").dblclick();
  expect(await left()).toBeGreaterThan(0);

  await page.locator("#btn-window-minimize").click();
  await expect(page.locator("body")).toHaveClass(/focus-mode/);
  await page.keyboard.press("Escape");
  await expect(page.locator("body")).not.toHaveClass(/focus-mode/);

  let question = "";
  page.on("dialog", dialog => { question = dialog.message(); void dialog.dismiss(); });
  await page.locator(".tree-item", { hasText: "Sat-8" }).first().click();
  await page.keyboard.press("Delete");
  await page.locator("#btn-window-close").click();
  expect(question).toBe("Discard unsaved changes?");
});

test("an open menu follows the pointer along the bar, and view options carry their check state", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  const file = page.locator('[data-menu="file"]'), view = page.locator('[data-menu="view"]');
  await view.hover();
  await expect(view).not.toHaveClass(/open/);
  await file.click();
  await view.hover();
  await expect(view).toHaveClass(/open/);
  await expect(file).not.toHaveClass(/open/);
  const moon = page.locator('.menu-dropdown-item[aria-checked]', { hasText: /^Moon$/ });
  await expect(moon).toHaveAttribute("aria-checked", "true");
  await moon.click();
  await expect(moon).toHaveAttribute("aria-checked", "false");
});
