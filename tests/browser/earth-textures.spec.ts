import { expect, test } from "@playwright/test";
import { openLayers, pauseAtStart, pinWallClock } from "./fixtures.ts";

test("the globe starts on the light Earth maps and leaves clouds and 8K maps for later", async ({ page }) => {
  const errors: string[] = [];
  const responses = new Map<string, number>();
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  page.on("response", response => {
    const path = new URL(response.url()).pathname;
    if (path.includes("/textures/earth-")) responses.set(path.split("/").pop()!, response.status());
  });
  await pinWallClock(page);
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await pauseAtStart(page);

  const maps = await page.evaluate(async () => {
    interface Uniform { readonly value: { readonly image?: { readonly width: number; readonly height: number } } | null }
    const viewer = () => (window as unknown as { __viewer: { earthUniforms: Record<string, Uniform> | null; cloudsUniforms: Record<string, Uniform> | null } }).__viewer;
    for (let attempt = 0; attempt < 100 && !viewer().earthUniforms?.normalMap?.value?.image; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const size = (uniform: Uniform | undefined): string => {
      const image = uniform?.value?.image;
      return image ? `${image.width}x${image.height}` : "missing";
    };
    const earth = viewer().earthUniforms!;
    return {
      day: size(earth.dayTexture), night: size(earth.nightTexture), normal: size(earth.normalMap),
      normalStrength: (earth.normalStrength as unknown as { value: number }).value,
    };
  });
  for (const [name, dimensions] of Object.entries(maps)) {
    if (name === "normalStrength") continue;
    // Startup maps are 4K colour and a 2K normal map: 8K uploads froze the first frames.
    expect(dimensions, name).toBe(name === "normal" ? "2048x1024" : "4096x2048");
  }
  expect(maps.normalStrength).toBeGreaterThan(0);
  expect([...responses.entries()].sort()).toEqual([
    ["earth-day-4k.webp", 200], ["earth-night-4k.webp", 200], ["earth-normal-2k.webp", 200],
  ]);
  expect(errors).toEqual([]);
});

test("the Clouds toggle owns the only cloud shell in the scene", async ({ page }) => {
  await pinWallClock(page);
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await pauseAtStart(page);

  // The earth material used to be attached twice, which left a second cloud shell nothing
  // could hide: clouds stayed on the globe with the toolbar toggle off.
  const shells = async (): Promise<{ total: number; visible: number; controlled: number }> => page.evaluate(async () => {
    interface Object3D { readonly visible: boolean; readonly material?: { readonly uniforms?: Record<string, unknown> }; traverse(visit: (object: Object3D) => void): void }
    const viewer = (window as unknown as { __viewer: { scene: Object3D; cloudsMesh: Object3D | null } }).__viewer;
    const found: Object3D[] = [];
    viewer.scene.traverse(object => { if (object.material?.uniforms?.["cloudTexture"] !== undefined) found.push(object); });
    return { total: found.length, visible: found.filter(object => object.visible).length, controlled: found.filter(object => object === viewer.cloudsMesh).length };
  });
  // The 5.6 MB cloud map loads the first time clouds are turned on.
  expect(await shells()).toEqual({ total: 0, visible: 0, controlled: 0 });
  await openLayers(page);
  await page.locator("#show-clouds").check();
  await expect.poll(async () => shells(), { timeout: 10_000 }).toEqual({ total: 1, visible: 1, controlled: 1 });
  await page.locator("#show-clouds").uncheck();
  await expect.poll(async () => (await shells()).visible).toBe(0);
});

test("the surface grid is off by default and follows the Grid toggle", async ({ page }) => {
  await pinWallClock(page);
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await pauseAtStart(page);

  const visibleGridLines = async (): Promise<number> => page.evaluate(() => {
    const viewer = (window as unknown as { __viewer: { graticule: readonly { visible: boolean }[] } }).__viewer;
    return viewer.graticule.filter(line => line.visible).length;
  });
  await expect(page.locator("#show-grid")).not.toBeChecked();
  await expect.poll(visibleGridLines).toBe(0);
  await openLayers(page);
  await page.locator("#show-grid").check();
  // Grid, equator and prime meridian.
  await expect.poll(visibleGridLines).toBe(3);
  await page.locator("#show-grid").uncheck();
  await expect.poll(visibleGridLines).toBe(0);
});

test("glow is off until asked for and draws without a shader error", async ({ page }) => {
  const problems: string[] = [];
  page.on("pageerror", error => problems.push(error.message));
  page.on("console", message => { if (/THREE|WebGL|shader/i.test(message.text()) && ["error", "warning"].includes(message.type()) && !/ReadPixels|GPU stall/i.test(message.text())) problems.push(message.text()); });
  await page.goto("/");
  await expect(page.locator("canvas.orbit-canvas")).toBeVisible();
  await expect(page.locator("#show-glow")).not.toBeChecked();
  await page.locator("#show-glow").evaluate((box: HTMLInputElement) => { box.checked = true; box.dispatchEvent(new Event("change", { bubbles: true })); });
  await page.waitForTimeout(1500);
  expect(problems).toEqual([]);
});
