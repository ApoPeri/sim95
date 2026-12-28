import { expect, test } from "@playwright/test";

// The interface says what it does: controls look like what they are, and nothing is too small or too faint to read.
test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle(/Demo/);
});

test("closing the tab asks first only when there are unsaved changes", async ({ page }) => {
  const asks = () => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  expect(await asks()).toBe(false);
  await page.evaluate(() => document.querySelector<HTMLElement>('[data-action="add-target"]')!.click());
  await expect(page).toHaveTitle(/\*/);
  expect(await asks()).toBe(true);
});

test("the columns of the link table do not run into each other", async ({ page }) => {
  await page.locator('.panel-tab[data-tab="links"]').click();
  await expect(page.locator("#links-table-body tr").first()).toBeVisible();
  const { overflowing, sideways } = await page.evaluate(() => ({
    overflowing: [...document.querySelectorAll<HTMLElement>("#links-table :is(th, td)")].filter(cell => cell.scrollWidth > cell.clientWidth + 1).map(cell => cell.textContent),
    sideways: document.getElementById("links-table-container")!.scrollWidth - document.getElementById("links-table-container")!.clientWidth,
  }));
  expect(overflowing).toEqual([]);
  expect(sideways).toBeLessThanOrEqual(0);
});

test("buttons in the side panel are no smaller than the rest of its text, and enabled ones can be read", async ({ page }) => {
  const poor = await page.evaluate(() => {
    const light = (color: string) => {
      const [r, g, b] = color.match(/[\d.]+/g)!.slice(0, 3).map(value => { const c = Number(value) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    return [...document.querySelectorAll<HTMLButtonElement>("#props-pane .btn")].filter(button => {
      const style = getComputedStyle(button), a = light(style.color), b = light(style.backgroundColor);
      return parseFloat(style.fontSize) < 11 || !button.disabled && (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) < 4.5;
    }).map(button => button.id || button.textContent!.trim());
  });
  expect(poor).toEqual([]);
});

test("check-mark menu items are named without a drawn box", async ({ page }) => {
  for (const name of await page.locator('[role="menuitemcheckbox"]').evaluateAll(items => items.map(item => item.ariaLabel ?? item.textContent))) expect(name).not.toMatch(/[☐☑]/);
});

test("buttons in a row line up, and share one height", async ({ page }) => {
  const uneven = await page.evaluate(() => {
    const bad: string[] = [];
    document.querySelectorAll<HTMLElement>(".tab-page fieldset.folded > legend").forEach(legend => legend.click());
    for (const tab of document.querySelectorAll<HTMLElement>(".panel-tab")) {
      tab.click();
      for (const row of document.querySelectorAll<HTMLElement>(".tab-page.active .btn-row")) {
        if (!row.getClientRects().length) continue;
        const boxes = [...row.children].map(button => button.getBoundingClientRect()), edges = row.getBoundingClientRect();
        const wide = [...row.children].filter(button => !button.classList.contains("icon-btn")).map(button => button.getBoundingClientRect().width);
        if (boxes.some(box => Math.abs(box.height - 23) > 0.6 || Math.abs(box.top - boxes[0]!.top) > 0.6) || Math.abs(boxes.at(-1)!.right - edges.right) > 0.6 || row.children.length === wide.length && Math.max(...wide) - Math.min(...wide) > 1) bad.push(`${tab.dataset.tab}: ${row.textContent!.replace(/\s+/g, " ").trim()} ${boxes.map(box => `${box.width}x${box.height}`).join(" ")}`);
      }
    }
    return bad;
  });
  expect(uneven).toEqual([]);
});

test("every menu has the same rows, label inset and check mark, and opens against its button", async ({ page }) => {
  const shape = (selector: string) => page.locator(selector).filter({ visible: true }).evaluateAll(items => [...new Set(items.map(item => `${Math.round(item.getBoundingClientRect().height)} ${getComputedStyle(item).paddingLeft}`))]);
  await page.locator('[data-menu="view"]').click();
  // The row height follows the font, so the menu bar sets it and the others match.
  const bar = await shape(".menu-dropdown-item");
  expect(bar).toHaveLength(1);
  expect(bar[0]).toMatch(/ 24px$/);
  const mark = await page.locator('[data-action="view-moon"]').evaluate(item => getComputedStyle(item, "::before").clipPath);
  await page.keyboard.press("Escape");
  for (const name of ["Sat-1", "Atlanta"]) {
    await page.locator(".tree-item", { hasText: name }).first().click({ button: "right" });
    expect(await shape(".context-menu-item")).toEqual(bar);
    if (name === "Sat-1") expect(await page.locator('.context-menu-item[aria-checked="true"]').first().evaluate(item => getComputedStyle(item, "::before").clipPath)).toBe(mark);
    await page.keyboard.press("Escape");
  }
  await page.locator("#btn-layers").click();
  const gap = await page.evaluate(() => document.getElementById("layers-panel")!.getBoundingClientRect().top - document.getElementById("btn-layers")!.getBoundingClientRect().bottom);
  expect(Math.abs(gap)).toBeLessThan(1);
});

test("the missions to try are all missions", async ({ page }) => {
  const actions = await page.locator("#getting-started b ~ .btn").evaluateAll(buttons => buttons.map(button => (button as HTMLElement).dataset.action));
  expect(actions.length).toBeGreaterThan(0);
  for (const action of actions) expect(action).toMatch(/^start:.+\.json$/);
});

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  test("Getting Started speaks of touch, not of a mouse", async ({ page }) => {
    await page.evaluate(() => document.querySelector<HTMLElement>('[data-action="getting-started"]')!.click());
    await expect(page.locator(".hint-touch")).toBeVisible();
    await expect(page.locator(".hint-mouse")).toBeHidden();
  });
});
