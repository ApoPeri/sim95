import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { pauseAtStart, pinWallClock } from "./fixtures.ts";

const examples = readdirSync(new URL("../../examples/", import.meta.url)).filter(file => file.endsWith(".json"))
  // Builds leave private study files out of the menu (vite.config.ts); these tests run on a build.
  .filter(file => !/^private-/.test(file))
  .map(file => ({ file, name: (JSON.parse(readFileSync(new URL(`../../examples/${file}`, import.meta.url), "utf8")) as { name: string }).name }));

test("the Scenarios menu opens every example scenario and the default demo", async ({ page }) => {
  // Each example is opened in turn (a couple of seconds apiece under software rendering), so the
  // budget grows with the folder instead of sitting at the 30 s default.
  test.setTimeout(30_000 + examples.length * 5_000);
  await pinWallClock(page);
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await pauseAtStart(page);
  page.on("dialog", dialog => dialog.accept());
  expect(examples.length).toBeGreaterThan(0);
  for (const { file, name } of examples) {
    await page.locator('[data-menu="scenarios"]').click();
    await page.locator(`[data-menu="scenarios"] [data-action="scenario:${file}"]`).click();
    await expect(page).toHaveTitle(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  await page.locator('[data-menu="scenarios"]').click();
  await page.locator('[data-menu="scenarios"] [data-action="scenario-default"]').click();
  await expect(page).toHaveTitle(/\[Demo\]/);
});

test("a scenario with low-thrust flights opens with them planned, also where the planner cannot load", async ({ page }) => {
  page.on("dialog", dialog => dialog.accept());
  const messages: string[] = [];
  for (const works of [true, false]) {
    if (!works) await page.route(/flight-plan-worker/, route => route.abort());
    const planner = works ? page.waitForEvent("worker", worker => worker.url().includes("flight-plan-worker")) : null;
    await page.goto("/");
    await expect(page.locator(".orbit-canvas")).toBeVisible();
    await page.locator('[data-menu="scenarios"]').click();
    await page.locator('[data-action="scenario:lowthrust-moon-spiral.json"]').click();
    await planner;
    await expect(page).toHaveTitle(/Electric spiral/);
    await expect(page.locator("#burn-hud")).toBeVisible();
    messages.push(await page.locator("#mnv-list").innerText());
  }
  expect(messages[0]).toContain("Electric");
  expect(messages[1]).toBe(messages[0]);
});

test("a new thrust for a low-thrust flight is planned away from the page, and the latest of two quick edits counts", async ({ page }) => {
  page.on("dialog", dialog => dialog.accept());
  await page.addInitScript(() => localStorage.setItem("sim95.detailLevel", "advanced"));
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await page.locator('[data-menu="scenarios"]').click();
  await page.locator('[data-action="scenario:lowthrust-moon-spiral.json"]').click();
  await expect(page).toHaveTitle(/Electric spiral/);
  const list = page.locator("#mnv-list"), before = await list.innerText();
  const planner = page.waitForEvent("worker", worker => worker.url().includes("flight-plan-worker"));
  const set = (id: string, factor: number) => page.evaluate(([id, factor]) => {
    const field = document.getElementById(id as string) as HTMLInputElement;
    field.value = String(field.valueAsNumber * (factor as number));
    field.dispatchEvent(new Event("change", { bubbles: true }));
    return field.value;
  }, [id, factor] as const);
  const thrust = await set("prop-ep-thrust", 1.02), dry = await set("prop-dry", 1.01);
  await planner;
  expect(await list.innerText()).toBe(before);
  await expect(list).not.toHaveText(before, { useInnerText: true, timeout: 20_000 });
  await expect(page.locator("#prop-ep-thrust")).toHaveValue(thrust);
  await expect(page.locator("#prop-dry")).toHaveValue(dry);
});
