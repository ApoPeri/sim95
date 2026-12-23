import { expect, test } from "@playwright/test";
import { pauseAtStart, pinWallClock } from "./fixtures.ts";

interface Quaternionish { readonly x: number; readonly y: number; readonly z: number; readonly w: number }
interface SceneObject { readonly name: string; readonly visible: boolean; traverse(visit: (object: SceneObject) => void): void }
interface ViewerHandle {
  readonly scene: SceneObject;
  readonly world: { readonly quaternion: Quaternionish };
}

test("the Moon is drawn, Lagrange points and the Earth–Moon rotating view follow the View menu", async ({ page }) => {
  test.slow(); // forty zoom steps take over 30 s with software rendering
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await pinWallClock(page);
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await pauseAtStart(page);

  const state = (): Promise<{ moon: boolean; rotation: Quaternionish; labels: string[] }> => page.evaluate(() => {
    const viewer = (window as unknown as { __viewer: ViewerHandle }).__viewer;
    let moon = false;
    viewer.scene.traverse(object => { if (object.name === "moon") moon = object.visible; });
    const labels = [...document.querySelectorAll<HTMLElement>(".lagrange-label")].filter(label => !label.hidden).map(label => label.textContent ?? "");
    const { x, y, z, w } = viewer.world.quaternion;
    return { moon, rotation: { x, y, z, w }, labels };
  });

  const initial = await state();
  expect(initial.moon).toBe(true);
  expect(initial.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 });

  const menu = async (action: string): Promise<void> => {
    await page.evaluate(name => document.querySelector<HTMLElement>(`[data-action="${name}"]`)!.click(), action);
  };
  await menu("view-moon");
  await expect.poll(async () => (await state()).moon).toBe(false);
  await menu("view-moon");
  await expect.poll(async () => (await state()).moon).toBe(true);

  // Zoomed out far enough, every libration point has a label.
  await menu("view-lagrange");
  await page.locator(".orbit-canvas").hover();
  for (let i = 0; i < 40; i += 1) await page.mouse.wheel(0, 400);
  await expect.poll(async () => (await state()).labels.length).toBeGreaterThanOrEqual(3);

  await menu("view-em-rotating");
  await expect.poll(async () => Math.abs((await state()).rotation.w)).toBeLessThan(0.9999);
  await menu("view-em-rotating");
  await expect.poll(async () => (await state()).rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 });
  expect(errors).toEqual([]);
});

test("a satellite can be made Moon-centred from the property panel", async ({ page }) => {
  await pinWallClock(page);
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await pauseAtStart(page);
  await page.locator("#prop-central-body").selectOption("moon");
  await expect(page.locator("#prop-propagator")).toHaveValue("numerical");
  // The satellite keeps its altitude: GEO's 35 744 km perigee altitude plus the Moon's 1737 km radius.
  await expect(page.locator("#prop-sma")).toHaveValue(/^37518\./);
  await expect(page.locator("#prop-fm-moon")).toBeChecked();
  const distanceKm = (): Promise<number> => page.evaluate(() => {
    const eci = JSON.parse(document.getElementById("canvas-container")!.dataset.eci!) as { positionM: number[] };
    return Math.hypot(eci.positionM[0]!, eci.positionM[1]!, eci.positionM[2]!) / 1000;
  });
  // In lunar orbit: within the Moon's perigee–apogee range of Earth, give or take the 37 519 km orbit radius.
  await expect.poll(distanceKm).toBeGreaterThan(354000 - 37600);
  expect(await distanceKm()).toBeLessThan(409000 + 37600);
  // A satellite made lunar leaves its constellation (which stays around Earth) and is listed under the Moon row.
  const moonRow = page.locator('#object-tree .tree-item[data-key="moon"]');
  await expect(moonRow).toContainText("1 orbiting");
  await expect(page.locator('#object-tree .tree-item[data-type=satellite][data-id="satellite-1"]')).toHaveCount(1);
});
