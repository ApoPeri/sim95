import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { encodeVectorTile } from "../unit/vector-tile-fixture.ts";

async function openImaging(page: Page, scene = "canal"): Promise<void> {
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await page.evaluate(() => document.querySelector<HTMLElement>('[data-action="scenario:synthetic-imagery.json"]')!.click());
  await expect(page.locator(".tree-item", { hasText: "Optical-1" })).toBeVisible();
  await page.evaluate(kind => { document.querySelector<HTMLSelectElement>("#img-scene")!.value = kind; document.querySelector<HTMLElement>('[data-action="open-imaging"]')!.click(); }, scene);
  await expect(page.locator("#imaging-modal")).toBeVisible();
}

/** Unfolds a section of settings. */
const openSection = (page: Page, name: string): Promise<void> => page.locator("#img-setup").getByRole("button", { name, exact: true }).click();

/** Distinct grey levels in the image: a blank or failed one has next to none. */
const tones = (page: Page): Promise<number> => page.locator("#img-canvas").evaluate((canvas: HTMLCanvasElement) => {
  const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height), seen = new Set<number>();
  for (let k = 0; k < data.length; k += 4) seen.add(data[k]!);
  return seen.size;
});

test("optical and radar images render without asking any other site", async ({ page }) => {
  const elsewhere: string[] = [];
  page.on("request", request => { const url = new URL(request.url()); if (/^http/.test(url.protocol) && !/^(localhost|127\.0\.0\.1)$/.test(url.hostname)) elsewhere.push(url.host); });
  await openImaging(page);
  await page.locator("#img-target").selectOption({ index: 0 });
  await page.locator("#btn-img-pass").click();
  await expect(page.locator("#img-status")).toContainText("Clock moved");
  await expect(page.locator("#img-status")).toContainText("GSD", { timeout: 20_000 });
  expect(await tones(page)).toBeGreaterThan(60);
  await page.locator("#img-tab-sar").click();
  await page.locator("#btn-img-pass").click();
  await expect(page.locator("#img-status")).toContainText("NESZ", { timeout: 20_000 });
  expect(await tones(page)).toBeGreaterThan(60);
  expect(elsewhere).toEqual([]);
});

test("the radar tab makes a picture at once, and one it cannot make does not leave the camera's in its place", async ({ page }) => {
  await openImaging(page);
  await page.locator("#img-target").selectOption({ label: "Nadir" });
  await expect(page.locator("#img-status")).toContainText("GSD", { timeout: 20_000 });
  await expect.poll(() => tones(page), { timeout: 20_000 }).toBeGreaterThan(60);
  // Too little bandwidth to tell anything apart in so narrow a scene.
  const set = (id: string, to: string) => page.locator(id).evaluate((field: HTMLInputElement, value) => { field.value = value; field.dispatchEvent(new Event("change", { bubbles: true })); }, to);
  await set("#img-size", "200");
  await set("#img-sar-bw", "5");
  await page.locator("#img-tab-sar").click();
  await expect(page.locator("#img-status")).toContainText("too coarse", { timeout: 20_000 });
  expect(await tones(page)).toBe(1);
  await expect(page.locator("#img-target option:checked")).toHaveText("To the side");
  await set("#img-sar-bw", "150");
  await expect(page.locator("#img-status")).toContainText("NESZ", { timeout: 20_000 });
  expect(await tones(page)).toBeGreaterThan(60);
});

test("a real map is fetched for any place, credited, and its absence explained", async ({ page }) => {
  let up = true;
  const tile = Buffer.from(encodeVectorTile([
    { layer: "building", type: 3, tags: { render_height: 30 }, paths: [[[500, 500], [3500, 500], [3500, 3500], [500, 3500]]] },
    { layer: "transportation", type: 2, tags: { class: "primary" }, paths: [[[0, 2000], [4096, 2000]]] },
  ]));
  await page.route("https://tiles.openfreemap.org/**", route => !up ? route.abort() : route.request().url().endsWith("/planet")
    ? route.fulfill({ json: { tiles: ["https://tiles.openfreemap.org/planet/test/{z}/{x}/{y}.pbf"] } })
    : route.fulfill({ body: tile, contentType: "application/x-protobuf" }));
  await page.route("https://s3.amazonaws.com/**", route => route.fulfill({ status: 404 }));
  await page.goto("/");
  await expect(page.locator("#img-scene")).toHaveValue("map");
  await openImaging(page, "map");
  await page.locator("#img-target").selectOption("imaging:any-place");
  await page.locator("#img-place").fill("nowhere");
  await page.locator("#btn-img-render").click();
  await expect(page.locator("#img-status")).toContainText("latitude, longitude");
  await page.locator("#img-place").fill("51.5007, -0.1246");
  await page.locator("#btn-img-pass").click();
  await expect(page.locator("#img-credits-text")).toContainText("OpenStreetMap", { timeout: 20_000 });
  // One click away, not in the way.
  await expect(page.locator("#img-credits-text")).toBeHidden();
  await expect(page.locator("#img-status")).not.toContainText("OpenStreetMap");
  await page.locator("#img-credits summary").click();
  await expect(page.locator("#img-credits-text")).toBeVisible();
  await expect(page.locator("#img-status")).toContainText("level ground");
  expect(await tones(page)).toBeGreaterThan(30);

  up = false;
  await page.locator("#img-place").fill("48.8584, 2.2945");
  await page.locator("#btn-img-render").click();
  await expect(page.locator("#img-status")).toContainText("needs the internet");
  await expect(page.locator("#btn-img-render")).toBeEnabled();
});

test("the sensor's own view is imaged, and a video plays, stops and saves", async ({ page }) => {
  test.slow();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await openImaging(page);
  await expect(page.locator("#img-target")).toHaveValue("imaging:boresight:");
  await expect(page.locator("#btn-img-pass")).toBeDisabled();
  await expect(page.locator("#img-status")).toContainText("GSD", { timeout: 30_000 });
  await page.locator("#img-target").selectOption({ index: 0 });
  await page.locator("#btn-img-pass").click();
  await expect(page.locator("#img-status")).toContainText("Clock moved");
  await expect(page.locator("#btn-img-render")).toBeEnabled({ timeout: 30_000 });
  await page.locator("#img-size").fill("300");
  await openSection(page, "Video");
  await page.locator("#img-video-span").fill("1");
  await page.locator("#img-video-fps").fill("4");
  await page.locator("#btn-img-video").click();
  await expect(page.locator("#img-status")).toContainText("4 frames", { timeout: 60_000 });
  await expect(page.locator("#btn-img-play")).toHaveText("Pause");
  await page.locator("#btn-img-play").click();
  await page.locator("#img-frame").fill("3");
  await expect(page.locator("#img-frame-time")).toHaveText(/^\d\d:\d\d:\d\d\.\dZ$/);
  const download = page.waitForEvent("download");
  await page.locator("#btn-img-save").click();
  expect((await download).suggestedFilename()).toMatch(/\.(mp4|webm)$/);
  await page.locator("#img-video-span").fill("600");
  await page.locator("#btn-img-video").click();
  await expect(page.locator("#img-status")).toContainText("at most 160");
  await page.locator("#img-video-span").fill("30");
  await page.locator("#btn-img-video").click();
  await page.locator("#btn-img-video", { hasText: "Stop" }).click();
  await expect(page.locator("#btn-img-video")).toHaveText("Video");
  await page.locator("#btn-img-render").click();
  await expect(page.locator("#img-player")).toBeHidden({ timeout: 60_000 });
  expect(errors).toEqual([]);
});

test("live views run several at once, follow the clock and open again as they were", async ({ page }) => {
  test.slow();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await openImaging(page);
  await page.locator("#img-target").selectOption({ index: 0 });
  await page.locator("#btn-img-pass").click();
  await expect(page.locator("#img-status")).toContainText("GSD", { timeout: 30_000 });
  await page.locator("#imaging-modal-minimize").click();
  await expect(page.locator("#imaging-modal")).toBeHidden();
  const views = page.locator(".live-view");
  await expect(views).toHaveCount(1);
  await page.evaluate(() => document.querySelector<HTMLElement>('[data-action="open-imaging"]')!.click());
  await page.locator("#img-target").selectOption({ index: 1 });
  await page.locator("#btn-img-live").click();
  await expect(views).toHaveCount(2);
  const frames = () => views.locator("canvas").evaluateAll(nodes => nodes.map(node => Number(node.dataset.frames ?? 0)));
  await expect.poll(async () => Math.min(...await frames()), { timeout: 30_000 }).toBeGreaterThan(0);
  // The clock stands still: so do the pictures.
  await page.waitForTimeout(500);
  const before = await frames();
  await page.waitForTimeout(700);
  expect(await frames()).toEqual(before);
  await page.locator("#btn-play").click();
  await expect.poll(async () => (await frames()).every((count, index) => count > before[index]! + 1), { timeout: 30_000 }).toBe(true);
  await page.locator("#btn-pause").click();
  const from = (await views.first().boundingBox())!;
  await page.mouse.move(from.x + 60, from.y + 80);
  await page.mouse.down();
  await page.mouse.move(from.x + 160, from.y - 20, { steps: 4 });
  await page.mouse.up();
  const to = (await views.first().boundingBox())!;
  expect(Math.round(to.x - from.x)).toBe(100);
  expect(Math.round(to.y - from.y)).toBe(-100);
  // Neither dragging nor sizing takes it over the clock's bar.
  const bar = (await page.locator(".time-controls").boundingBox())!.y, foot = async () => { const box = (await views.first().boundingBox())!; return box.y + box.height; };
  await page.mouse.move(to.x + 60, to.y + 80);
  await page.mouse.down();
  await page.mouse.move(to.x + 60, bar + 40, { steps: 4 });
  await page.mouse.up();
  expect(await foot()).toBeLessThanOrEqual(bar);
  const low = (await views.first().boundingBox())!;
  await page.mouse.move(low.x + low.width - 4, low.y + low.height - 4);
  await page.mouse.down();
  await page.mouse.move(low.x + low.width + 60, bar + 40, { steps: 4 });
  await page.mouse.up();
  expect(await foot()).toBeLessThanOrEqual(bar);
  await page.mouse.move(low.x + 60, low.y + 80);
  await page.mouse.down();
  await page.mouse.move(low.x + 60, 160, { steps: 4 });
  await page.mouse.up();
  const second = await page.locator("#img-target option").nth(1).textContent();
  await views.nth(1).hover();
  await views.nth(1).getByRole("button", { name: "Restore" }).click();
  await expect(page.locator("#imaging-modal")).toBeVisible();
  await expect(page.locator("#img-target option:checked")).toHaveText(second!);
  await expect(page.locator("#img-scene")).toHaveValue("canal");
  await expect(views).toHaveCount(1);
  await page.locator("#imaging-modal-close").click();
  await views.first().hover();
  await views.first().getByRole("button", { name: "Close" }).click();
  await expect(views).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a satellite's menu opens a live view of all that its sensor sees", async ({ page }) => {
  await page.route("https://tiles.openfreemap.org/**", route => route.request().url().endsWith("/planet")
    ? route.fulfill({ json: { tiles: ["https://tiles.openfreemap.org/planet/test/{z}/{x}/{y}.pbf"] } }) : route.fulfill({ status: 404 }));
  await page.route("https://s3.amazonaws.com/**", route => route.fulfill({ status: 404 }));
  await page.goto("/");
  await page.locator('#object-tree .tree-item[data-type="satellite"]').nth(2).click({ button: "right" });
  await page.locator("#satellite-context-menu .context-menu-item", { hasText: "Live View" }).click();
  const view = page.locator(".live-view");
  await expect(view).toHaveCount(1);
  await expect.poll(() => view.locator("canvas").getAttribute("data-frames"), { timeout: 30_000 }).not.toBeNull();
  await expect(view.locator(".live-view-credit")).toBeVisible();
  await view.hover();
  await view.getByRole("button", { name: "Restore" }).click();
  await expect(page.locator("#img-status")).toContainText("Sensor sees", { timeout: 30_000 });
  await expect(page.locator("#img-target")).toHaveValue(/^imaging:boresight:./);
});

/** A made-up town for every tile, so no test asks the real service. */
async function fakeMap(page: Page): Promise<void> {
  const tile = Buffer.from(encodeVectorTile([
    { layer: "building", type: 3, tags: { render_height: 30 }, paths: [[[500, 500], [3500, 500], [3500, 3500], [500, 3500]]] },
    { layer: "transportation", type: 2, tags: { class: "primary" }, paths: [[[0, 2000], [4096, 2000]]] },
  ]));
  await page.route("https://tiles.openfreemap.org/**", route => route.request().url().endsWith("/planet")
    ? route.fulfill({ json: { tiles: ["https://tiles.openfreemap.org/planet/test/{z}/{x}/{y}.pbf"] } })
    : route.fulfill({ body: tile, contentType: "application/x-protobuf" }));
  await page.route("https://s3.amazonaws.com/**", route => route.fulfill({ status: 404 }));
  await page.route("https://tiles.maps.eox.at/**", route => route.fulfill({ status: 404 }));
}

/** Macs run the tests on their own graphics chip and need no asking; elsewhere the browser's is software, which has to be asked for. */
const CHIP = process.platform === "darwin" ? "/" : "/?gpu-imagery=1";

test("an overhead daytime view is drawn on the graphics chip, and comes back to it when the chip was lost", async ({ page }) => {
  test.slow();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "warning" && /WebGL|live view/i.test(message.text())) errors.push(message.text()); });
  await fakeMap(page);
  await page.addInitScript(() => {
    const get = OffscreenCanvas.prototype.getContext as (this: OffscreenCanvas, kind: string, options?: unknown) => unknown;
    (OffscreenCanvas.prototype as { getContext: unknown }).getContext = function (this: OffscreenCanvas, kind: string, options?: unknown) {
      const made = get.call(this, kind, options);
      if (kind === "webgl2") (window as unknown as { chip: unknown }).chip = made;
      return made;
    };
  });
  await page.goto(CHIP);
  await page.locator('[data-action="open-imaging"]').first().evaluate((node: HTMLElement) => node.click());
  await page.getByRole("button", { name: "London", exact: true }).click();
  await expect(page.locator("#img-status")).toContainText(/scene/, { timeout: 60_000 });
  // The pass may be a low one, or at night: here the Sun is up and the picture a map.
  await page.locator("#img-opt-sun-override").evaluate((node: HTMLInputElement) => { node.checked = true; node.dispatchEvent(new Event("change", { bubbles: true })); });
  await page.locator("#img-opt-north").evaluate((node: HTMLInputElement) => { node.checked = true; node.dispatchEvent(new Event("change", { bubbles: true })); });
  await page.locator("#imaging-modal-minimize, #btn-img-live").first().click();
  const canvas = page.locator(".live-view canvas");
  await expect(canvas).toHaveAttribute("data-drawn", "chip", { timeout: 60_000 });
  const spread = await canvas.evaluate((node: HTMLCanvasElement) => {
    const { data } = node.getContext("2d")!.getImageData(0, 0, node.width, node.height), levels = [];
    for (let k = 1; k < data.length; k += 4) levels.push(data[k]!);
    levels.sort((a, b) => a - b);
    return levels[Math.floor(levels.length * 0.95)]! - levels[Math.floor(levels.length * 0.05)]!;
  });
  expect(spread, "roofs, roads and shadows, not a flat colour").toBeGreaterThan(40);
  expect(errors).toEqual([]);
  // As after sleep or a driver's reset.
  await page.evaluate(() => (window as unknown as { chip: WebGL2RenderingContext }).chip.getExtension("WEBGL_lose_context")!.loseContext());
  await expect(canvas).toHaveAttribute("data-drawn", "processor", { timeout: 30_000 });
  await expect(canvas).toHaveAttribute("data-drawn", "chip", { timeout: 30_000 });
});

test("a slanted view, by day and by night, is drawn on the graphics chip, and night exposes for itself", async ({ page }) => {
  test.slow();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "warning" && /WebGL|live view/i.test(message.text())) errors.push(message.text()); });
  await fakeMap(page);
  await page.goto(CHIP);
  await page.locator('[data-action="open-imaging"]').first().evaluate((node: HTMLElement) => node.click());
  await expect(page.locator("#img-opt-exposure")).toHaveValue("light");
  await page.getByRole("button", { name: "London", exact: true }).click();
  const status = page.locator("#img-status"), elevation = async () => Number(/([\d.]+)° max elevation/.exec(await status.innerText())?.[1] ?? 90);
  await expect(status).toContainText("max elevation", { timeout: 60_000 });
  for (let k = 0; k < 8 && await elevation() >= 55; k += 1) {
    const before = await status.innerText();
    await page.locator("#btn-img-pass").click();
    await expect.poll(async () => { const now = await status.innerText(); return now !== before && now.includes("max elevation"); }, { timeout: 30_000 }).toBe(true);
  }
  expect(await elevation(), "a pass low enough for the camera's own view").toBeLessThan(55);
  await page.locator("#img-light").selectOption("night");
  // Night light without the night exposure of its own choice: the one the window starts with does it.
  await openSection(page, "Sun and exposure");
  await page.locator("#img-opt-exposure").selectOption("light");
  await page.locator("#btn-img-live").click();
  const view = page.locator(".live-view"), canvas = view.locator("canvas");
  await expect(canvas).toHaveAttribute("data-drawn", "chip", { timeout: 60_000 });
  await expect(view.locator(".live-view-caption")).toHaveText("Night", { timeout: 30_000 });
  const brightest = () => canvas.evaluate((node: HTMLCanvasElement) => { const { data } = node.getContext("2d")!.getImageData(0, 0, node.width, node.height); let most = 0; for (let k = 0; k < data.length; k += 4) most = Math.max(most, data[k]!); return most; });
  await expect.poll(brightest, { message: "lamps show", timeout: 30_000 }).toBeGreaterThan(150);
  expect(errors).toEqual([]);
});

test("a narrow sensor pointed far to the side is imaged in its own perspective, edges and all", async ({ page }) => {
  test.slow();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "warning" && /WebGL|live view/i.test(message.text())) errors.push(message.text()); });
  await fakeMap(page);
  const mission = JSON.parse(readFileSync(new URL("../../examples/leo-imaging-passes.json", import.meta.url), "utf8")), seventh = mission.satellites.find((item: { name: string }) => item.name === "Imaging-20 2.2");
  seventh.sensors[0].geometry = { shape: "cone", halfAngleRad: Math.PI / 180 };
  seventh.sensors[0].pointing = { mode: "custom", offNadirRad: 62 * Math.PI / 180, azimuthRad: 270 * Math.PI / 180 };
  Object.assign(mission, { satellites: [seventh], analyses: [], cases: [], view: { ...mission.view, selectedId: seventh.id, startOffsetS: 17_880, playing: false } });
  await page.route(url => url.pathname === "/oblique.json", route => route.fulfill({ json: mission }));
  await page.goto(`${CHIP}${CHIP.includes("?") ? "&" : "?"}scenario=/oblique.json`);
  await fakePhotos(page);
  await page.locator('[data-action="open-imaging"]').first().evaluate((node: HTMLElement) => node.click());
  await page.locator("#img-target").selectOption(`imaging:boresight:${seventh.sensors[0].id}`);
  await page.locator("#img-scene").selectOption("map");
  await page.locator("#img-sensor-fov").check();
  await expect(page.locator("#img-status")).toContainText(/as the sensor sees it: 17\.\d° elevation[^]*2\.0° × 2\.0°, 45\.\d km across/, { timeout: 60_000 });

  // Hills are left out, and their heights not fetched, until they are asked for.
  const heights: string[] = [], terrain = page.locator("#img-opt-terrain"), done = page.locator("#btn-img-render");
  const tile = await page.evaluate(() => {
    const canvas = document.createElement("canvas"), context = canvas.getContext("2d")!;
    canvas.width = canvas.height = 256;
    // Ridges of 1500 m on ground of 476 m: 256 R + G - 32768.
    for (let x = 0; x < 256; x += 32) { context.fillStyle = x % 64 ? "rgb(133, 220, 0)" : "rgb(129, 220, 0)"; context.fillRect(x, 0, 32, 256); }
    return canvas.toDataURL("image/png").split(",")[1]!;
  });
  await page.route("https://s3.amazonaws.com/**", route => { heights.push(route.request().url()); return route.fulfill({ body: Buffer.from(tile, "base64"), contentType: "image/png", headers: { "access-control-allow-origin": "*" } }); });
  await expect(done).toBeEnabled({ timeout: 30_000 });
  await expect(terrain).not.toBeChecked();
  await done.click();
  await expect(done).toBeEnabled({ timeout: 30_000 });
  await expect(page.locator("#img-status")).toContainText("as the sensor sees it");
  await expect(page.locator("#img-credits-text")).not.toContainText("Terrain:");
  expect(heights).toEqual([]);
  await terrain.evaluate((node: HTMLInputElement) => { node.checked = true; node.dispatchEvent(new Event("change", { bubbles: true })); });
  await expect(page.locator("#img-credits-text")).toContainText("Terrain: Mapzen", { timeout: 60_000 });
  expect(heights.length).toBeGreaterThan(0);
  expect(heights.length, "a few coarse tiles").toBeLessThan(33);
  await page.locator("#btn-img-live").click();
  const canvas = page.locator(".live-view canvas");
  await expect(canvas).toHaveAttribute("data-drawn", "chip", { timeout: 60_000 });
  const [middle, corner, wide, high] = await canvas.evaluate((node: HTMLCanvasElement) => {
    const mean = (x: number, y: number) => { const { data } = node.getContext("2d")!.getImageData(x, y, 12, 12); let sum = 0; for (let k = 0; k < data.length; k += 4) sum += data[k + 1]!; return sum / 144; };
    return [mean(node.width / 2 - 6, node.height / 2 - 6), mean(0, 0), node.width, node.height] as const;
  });
  expect(wide, "a round sensor's picture is square").toBe(high);
  expect(corner, "outside the sensor's edge it is darkened").toBeLessThan(0.7 * middle);
  expect(errors).toEqual([]);
});

test("without a graphics chip live views are drawn by the processor", async ({ page }) => {
  test.slow();
  await fakeMap(page);
  await page.addInitScript(() => {
    const get = OffscreenCanvas.prototype.getContext as (this: OffscreenCanvas, kind: string, options?: unknown) => unknown;
    (OffscreenCanvas.prototype as { getContext: unknown }).getContext = function (this: OffscreenCanvas, kind: string, options?: unknown) { return kind === "webgl2" ? null : get.call(this, kind, options); };
  });
  await page.goto("/");
  await page.locator('[data-action="open-imaging"]').first().evaluate((node: HTMLElement) => node.click());
  await page.getByRole("button", { name: "London", exact: true }).click();
  await expect(page.locator("#img-status")).toContainText(/scene/, { timeout: 60_000 });
  for (const id of ["img-opt-sun-override", "img-opt-north"]) await page.locator(`#${id}`).evaluate((node: HTMLInputElement) => { node.checked = true; node.dispatchEvent(new Event("change", { bubbles: true })); });
  await page.locator("#btn-img-live").click();
  await expect(page.locator(".live-view canvas")).toHaveAttribute("data-drawn", "processor", { timeout: 60_000 });
});

test("a radar live view slides over the ground under a fast clock, and stands still on the clock's time when it stops", async ({ page }) => {
  test.slow();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await fakeMap(page);
  const mission = JSON.parse(readFileSync(new URL("../../examples/leo-imaging-passes.json", import.meta.url), "utf8")), seventh = mission.satellites.find((item: { name: string }) => item.name === "Imaging-20 2.2");
  seventh.sensors[0].pointing = { mode: "custom", offNadirRad: 0.6, azimuthRad: Math.PI / 2 };
  Object.assign(mission, { satellites: [seventh], analyses: [], cases: [], view: { ...mission.view, selectedId: seventh.id, startOffsetS: 900, playing: false, timeRate: 60 } });
  await page.route(url => url.pathname === "/side.json", route => route.fulfill({ json: mission }));
  await page.goto("/?scenario=/side.json");
  await page.locator('[data-action="open-imaging"]').first().evaluate((node: HTMLElement) => node.click());
  await page.locator("#img-tab-sar").click();
  await page.locator("#img-target").selectOption(`imaging:boresight:${seventh.sensors[0].id}`);
  await page.locator("#img-scene").selectOption("map");
  await page.locator("#btn-img-live").click();
  const canvas = page.locator(".live-view canvas"), caption = page.locator(".live-view-caption");
  await expect(canvas).toHaveAttribute("data-drawn", "processor", { timeout: 60_000 });
  await page.locator('[data-action="play"], #btn-play').first().evaluate((node: HTMLElement) => node.click());
  await expect(canvas).toHaveAttribute("data-drawn", "strip", { timeout: 60_000 });
  await expect(caption).toHaveText("Slowed");
  const frames = async () => Number(await canvas.getAttribute("data-frames")), before = await frames();
  await expect.poll(frames, { timeout: 20_000 }).toBeGreaterThan(before + 30);
  await page.locator("#btn-pause").evaluate((node: HTMLElement) => node.click());
  await expect(canvas).toHaveAttribute("data-drawn", "processor", { timeout: 30_000 });
  await expect(caption).toHaveText("");
  expect(errors).toEqual([]);
});

test("live radar views of a place share out their pictures among idle workers, and keep drawing", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "hardwareConcurrency", { get: () => 8 });
    const sent: Record<string, number> = {}, post = Worker.prototype.postMessage as (...items: unknown[]) => void;
    Object.assign(globalThis, { sentJobs: sent });
    Worker.prototype.postMessage = function (this: Worker, ...items: unknown[]) { const kind = (items[0] as { job?: { kind: string } }).job?.kind; if (kind) sent[kind] = (sent[kind] ?? 0) + 1; post.apply(this, items); };
  });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await openImaging(page);
  await page.locator("#img-target").selectOption({ index: 0 });
  await page.locator("#img-tab-sar").click();
  await page.locator("#btn-img-pass").click();
  await expect(page.locator("#img-status")).toContainText("NESZ", { timeout: 20_000 });
  for (const size of ["500", "600"]) {
    await page.locator("#img-size").evaluate((field: HTMLInputElement, value) => { field.value = value; field.dispatchEvent(new Event("change", { bubbles: true })); }, size);
    await page.locator("#btn-img-live").evaluate((node: HTMLElement) => node.click());
  }
  await page.locator('[data-action="play"], #btn-play').first().evaluate((node: HTMLElement) => node.click());
  const canvases = page.locator(".live-view canvas"), jobs = () => page.evaluate(() => (globalThis as unknown as { sentJobs: Record<string, number> }).sentJobs);
  await expect(canvases).toHaveCount(2);
  await expect.poll(async () => (await jobs()).liveSarFinish ?? 0, { timeout: 30_000 }).toBeGreaterThan(5);
  const { liveSarShare, liveSarFinish, liveScene } = await jobs();
  expect(liveSarShare!).toBeGreaterThanOrEqual(4 * (liveSarFinish! - 1));
  // A worker is told of a scene once, not at every picture.
  expect(liveScene!).toBeLessThan(6);
  const drawn = () => canvases.evaluateAll(nodes => Math.min(...nodes.map(node => Number((node as HTMLCanvasElement).dataset.frames ?? 0)))), before = await drawn();
  await expect.poll(drawn, { timeout: 20_000 }).toBeGreaterThan(before + 10);
  expect(errors).toEqual([]);
});

/** Satellite photos, half meadow and half sand, for a page that has opened. Which were asked for. */
async function fakePhotos(page: Page): Promise<string[]> {
  const photo = await page.evaluate(() => {
    const canvas = document.createElement("canvas"), context = canvas.getContext("2d")!;
    canvas.width = canvas.height = 256;
    for (let x = 0; x < 256; x += 8) { context.fillStyle = x % 16 ? "#3c5028" : "#c8b48c"; context.fillRect(x, 0, 8, 256); }
    return canvas.toDataURL("image/jpeg", 0.95).split(",")[1]!;
  });
  const asked: string[] = [];
  await page.route("https://tiles.maps.eox.at/**", route => { asked.push(route.request().url()); return route.fulfill({ body: Buffer.from(photo, "base64"), contentType: "image/jpeg", headers: { "access-control-allow-origin": "*" } }); });
  return asked;
}

const setTint = (page: Page, percent: string) => page.locator("#img-tint").evaluate((node: HTMLInputElement, value) => { node.value = value; node.dispatchEvent(new Event("change", { bubbles: true })); }, percent);

test("a still on real ground asks for a few photos to tint it by and credits them; at 0 % it asks for none", async ({ page }) => {
  await fakeMap(page);
  await page.goto("/");
  const asked = await fakePhotos(page), status = page.locator("#img-status");
  await page.locator('[data-action="open-imaging"]').first().evaluate((node: HTMLElement) => node.click());
  // The picture the window opens with comes first.
  await expect(status).toContainText(/GSD|pixel|sees/, { timeout: 60_000 });
  await setTint(page, "0");
  asked.length = 0;
  await page.getByRole("button", { name: "London", exact: true }).click();
  await expect(status).toContainText(/scene/, { timeout: 60_000 });
  await expect(page.locator("#img-credits-text")).not.toContainText("Copernicus");
  expect(asked).toEqual([]);
  await setTint(page, "80");
  await expect(page.locator("#img-credits-text")).toContainText("modified Copernicus Sentinel data 2016", { timeout: 60_000 });
  expect(asked.length).toBeGreaterThan(0);
  expect(asked.length).toBeLessThan(10);
});

test("until its ground is built the chip's view is a satellite photo, and says so with its credit", async ({ page }) => {
  test.slow();
  await fakeMap(page);
  await page.goto(CHIP);
  const asked = await fakePhotos(page);
  await page.locator('[data-action="open-imaging"]').first().evaluate((node: HTMLElement) => node.click());
  // The ground's own colours need photos too: here only the view's count.
  await setTint(page, "0");
  await page.getByRole("button", { name: "London", exact: true }).click();
  await expect(page.locator("#img-status")).toContainText(/scene/, { timeout: 60_000 });
  // Not those of the picture the window opened with.
  asked.length = 0;
  for (const id of ["img-opt-sun-override", "img-opt-north"]) await page.locator(`#${id}`).evaluate((node: HTMLInputElement) => { node.checked = true; node.dispatchEvent(new Event("change", { bubbles: true })); });
  // Wide enough that the photo is the finished picture.
  await page.locator("#img-size").evaluate((node: HTMLInputElement) => { node.value = "6000"; node.dispatchEvent(new Event("change", { bubbles: true })); });
  await page.locator("#btn-img-live").click();
  const view = page.locator(".live-view"), canvas = view.locator("canvas");
  await expect(view.locator(".live-view-caption")).toHaveText("Satellite photo", { timeout: 60_000 });
  await expect(canvas).toHaveAttribute("data-drawn", "chip");
  await expect(view.locator(".live-view-photo")).toContainText("modified Copernicus Sentinel data 2016");
  await expect(view.locator(".live-view-photo a").first()).toHaveAttribute("href", "https://cloudless.eox.at");
  await expect(view.locator(".live-view-photo")).toBeHidden();
  await view.locator(".live-view-credit summary").click();
  await expect(view.locator(".live-view-photo")).toBeVisible();
  expect(asked.length).toBeGreaterThan(0);
  expect(asked.length, "a handful of files, not a flood").toBeLessThan(20);
});

test("a view the satellite carries along has a coarser photo under the next ones, so it never waits for them", async ({ page }) => {
  test.slow();
  await fakeMap(page);
  // The ground never comes: photos are all there is.
  await page.route("https://tiles.openfreemap.org/**", route => route.abort());
  const mission = JSON.parse(readFileSync(new URL("../../examples/leo-imaging-passes.json", import.meta.url), "utf8")), seventh = mission.satellites.find((item: { name: string }) => item.name === "Imaging-20 2.2");
  seventh.sensors[0].pointing = { mode: "custom", offNadirRad: 0, azimuthRad: 0 };
  Object.assign(mission, { satellites: [seventh], analyses: [], cases: [], view: { ...mission.view, selectedId: seventh.id, startOffsetS: 900, playing: false, timeRate: 1 } });
  await page.route(url => url.pathname === "/down.json", route => route.fulfill({ json: mission }));
  await page.goto(`${CHIP}${CHIP.includes("?") ? "&" : "?"}scenario=/down.json`);
  const asked = await fakePhotos(page), zooms = () => new Set(asked.map(url => Number(/\/(\d+)\/\d+\/\d+\.jpg/.exec(url)![1])));
  // Of a width of one's own from the start, or the opening picture's photos would count.
  await page.locator("#img-sensor-fov").evaluate((node: HTMLInputElement) => { node.checked = false; });
  await page.locator('[data-action="open-imaging"]').first().evaluate((node: HTMLElement) => node.click());
  // The ground's own colours need photos too: here only the view's count.
  await setTint(page, "0");
  await page.locator("#img-target").selectOption(`imaging:boresight:${seventh.sensors[0].id}`);
  await page.locator("#img-scene").selectOption("map");
  await page.locator("#img-opt-sun-override").evaluate((node: HTMLInputElement) => { node.checked = true; node.dispatchEvent(new Event("change", { bubbles: true })); });
  // Too large to be swept over, too small to be the photo and no more.
  await page.locator("#img-size").evaluate((node: HTMLInputElement) => { node.value = "1950"; node.dispatchEvent(new Event("change", { bubbles: true })); });
  await page.locator("#btn-img-live").click();
  const canvas = page.locator(".live-view canvas");
  await expect(canvas).toHaveAttribute("data-drawn", "chip", { timeout: 60_000 });
  const sharpest = Math.max(...zooms());
  expect(zooms().has(sharpest - 2), "at rest one photo will do").toBe(false);
  await page.locator('[data-action="play"], #btn-play').first().evaluate((node: HTMLElement) => node.click());
  const others = () => [...zooms()].filter(zoom => zoom !== sharpest);
  await expect.poll(() => others().length, { timeout: 20_000 }).toBeGreaterThan(0);
  expect(others()[0], "the first of another size lies two steps under").toBe(sharpest - 2);
  const frames = async () => Number(await canvas.getAttribute("data-frames")), before = await frames();
  await expect.poll(frames, { timeout: 20_000 }).toBeGreaterThan(before + 30);
  expect(Math.min(...zooms()), "it never takes a jump for a great speed").toBeGreaterThanOrEqual(sharpest - 2);
});

test("the picture can match the sensor's field of view, which sets the width until the picture is zoomed", async ({ page }) => {
  test.slow();
  await fakeMap(page);
  await page.goto("/");
  const status = page.locator("#img-status"), box = page.locator("#img-sensor-fov"), size = page.locator("#img-size"), target = page.locator("#img-target");
  await page.locator('[data-action="open-imaging"]').first().evaluate((node: HTMLElement) => node.click());
  const own = await page.evaluate(() => {
    for (const satellite of document.querySelectorAll<HTMLOptionElement>("#img-opt-sat option")) {
      const list = satellite.parentElement as HTMLSelectElement;
      list.value = satellite.value; list.dispatchEvent(new Event("change", { bubbles: true }));
      const option = [...document.querySelectorAll<HTMLOptionElement>("#img-target option")].find(item => /^imaging:boresight:./.test(item.value));
      if (option) return option.value;
    }
    return null;
  });
  expect(own, "the demo has a satellite with a sensor").not.toBeNull();
  await page.locator("#img-opt-sun-override").evaluate((node: HTMLInputElement) => { node.checked = true; node.dispatchEvent(new Event("change", { bubbles: true })); });
  await target.selectOption(own!);
  // As the window comes; without it the width is one's own.
  await expect(box).toBeChecked();
  await box.uncheck();
  await expect(size).toBeEnabled();
  await box.check();
  await expect(size).toBeDisabled();
  await expect(status).toContainText("Sensor sees", { timeout: 60_000 });
  await page.locator("#img-canvas").hover();
  await page.mouse.wheel(0, -200);
  await expect(box).not.toBeChecked();
  await expect(size).toBeEnabled();
  // A place has no field of view to match.
  await page.getByRole("button", { name: "London", exact: true }).click();
  await expect(box).toBeDisabled();
});

test("a place button sets everything up; dragging, scrolling and light change the picture", async ({ page }) => {
  test.slow();
  await fakeMap(page);
  await page.goto("/");
  await page.locator('[data-action="open-imaging"]').first().evaluate((node: HTMLElement) => node.click());
  const status = page.locator("#img-status"), ready = page.locator("#btn-img-render"), london = page.getByRole("button", { name: "London", exact: true });
  await london.click();
  await expect(london).toHaveAttribute("aria-pressed", "true");
  await expect(status).toContainText(/max elevation\.[^]*pixel/, { timeout: 30_000 });
  await expect(ready).toBeEnabled();
  // Which way is up in the picture: north on a map, away from the satellite in the camera's own view.
  const upRad = Number(/up is (\d+)°/.exec(await status.innerText())?.[1] ?? 0) * Math.PI / 180;
  const box = (await page.locator("#img-canvas").boundingBox())!;
  await page.mouse.move(box.x + 200, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 320, box.y + 200, { steps: 4 });
  await page.mouse.up();
  await expect(london).toHaveAttribute("aria-pressed", "false");
  const [latitude, longitude] = (await page.locator("#img-place").inputValue()).split(",").map(Number);
  // Dragged right, the middle moves left across the picture.
  const metres = 120 * 800 / box.width, north = (latitude! - 51.5007) * 111_195, east = (longitude! + 0.1246) * 111_195 * Math.cos(51.5007 * Math.PI / 180);
  expect(Math.hypot(east + metres * Math.cos(upRad), north - metres * Math.sin(upRad))).toBeLessThan(5);
  await page.mouse.wheel(0, 200);
  await expect.poll(async () => Number(await page.locator("#img-size").inputValue())).toBeGreaterThan(800);
  await page.locator("#img-light").selectOption("night");
  await expect(page.locator("#img-opt-exposure")).toHaveValue("night");
  await expect(status).toContainText("NIGHT", { timeout: 30_000 });
  await openSection(page, "Weather and air");
  await page.locator("#img-opt-cloud").fill("20");
  await page.locator("#img-opt-cloud").blur();
  await expect(page.locator("#img-weather")).toHaveValue("custom");

  // The demo's clock ran: it waits at the pass, and runs on for a live view.
  await expect(page.locator("#playback-state")).toHaveText("Paused");
  await page.locator("#btn-img-live").click();
  await expect(page.locator("#playback-state")).toHaveText("Playing");
  await expect.poll(async () => Number(await page.locator(".live-view canvas").getAttribute("data-frames")), { timeout: 30_000 }).toBeGreaterThan(2);
  await page.locator(".live-view").hover();
  await page.locator(".live-view").getByRole("button", { name: "Restore" }).click();

  // The radar looks from the same satellite, at the same place.
  await page.locator("#img-light").selectOption("real");
  await expect(ready).toBeEnabled({ timeout: 30_000 });
  const camera = await page.locator("#img-opt-sat").inputValue();
  await expect(ready).toBeEnabled({ timeout: 30_000 });
  await page.locator("#img-tab-sar").click();
  await expect(page.locator("#img-sar-tx")).toHaveValue(camera);
  await expect(status).toContainText("(mono)", { timeout: 60_000 });
});

test("the globe's menu images the place clicked", async ({ page }) => {
  await fakeMap(page);
  await page.goto("/");
  const canvas = page.locator(".orbit-canvas");
  await expect(canvas).toBeVisible();
  const box = (await canvas.boundingBox())!, item = page.locator('#context-menu [data-action="place-image"]');
  await expect(async () => {
    await page.mouse.click(box.x + box.width / 2 + 20, box.y + box.height / 2 + 30, { button: "right" });
    await expect(item).toBeVisible({ timeout: 1000 });
  }).toPass();
  await item.click();
  await expect(page.locator("#img-target")).toHaveValue("imaging:any-place");
  await expect(page.locator("#img-status")).toContainText(/max elevation|No satellite passes/, { timeout: 30_000 });
});

test("one satellite images another: the spaceplane renders and saves as a model, with no JPEG setting", async ({ page }) => {
  await page.goto("/?scenario=scenarios/nei-spaceplane.json");
  await expect(page.locator(".tree-item", { hasText: "Imager-1" })).toBeVisible();
  await page.evaluate(() => document.querySelector<HTMLElement>('[data-action="open-imaging"]')!.click());
  await page.locator("#img-tab-nei").click();
  await expect(page.locator("#img-nei-model")).toHaveValue("spaceplane");
  await expect(page.locator("#img-nei-controls")).not.toContainText("JPEG");
  await page.locator("#btn-img-pass").click();
  await expect(page.locator("#img-status")).toContainText("IFOV", { timeout: 20_000 }); // only a finished picture says so
  expect(await tones(page)).toBeGreaterThan(60);
  const saved = page.waitForEvent("download");
  await page.locator("#btn-img-nei-obj").click();
  expect((await saved).suggestedFilename()).toBe("sim95-nei-spaceplane.obj");
});

test("the infrared tab goes to the thermal satellite, keeps night passes, and reads temperatures", async ({ page }) => {
  await openImaging(page);
  await page.locator("#img-target").selectOption({ index: 0 });
  await page.locator("#img-tab-ir").click();
  await expect(page.locator("#img-opt-sat option:checked")).toHaveText("IR-1");
  await expect(page.locator("#img-size")).toHaveValue("3000");
  await page.locator("#btn-img-pass").click();
  await expect(page.locator("#img-status")).toContainText("LONGWAVE IR", { timeout: 20_000 });
  expect(await tones(page)).toBeGreaterThan(40);
  await page.locator("#img-canvas").hover();
  await expect(page.locator("#img-ir-readout")).toHaveText(/Here: -?\d+\.\d °C/);
  await page.locator("#img-ir-band").selectOption("mwir");
  await expect(page.locator("#img-status")).toContainText("MIDWAVE IR", { timeout: 20_000 });
  await expect(page.locator("#img-ir-pitch")).toHaveValue("14");
  await expect(page.locator("#img-ir-focal")).toHaveValue("2");
  await page.locator("#img-ir-hour").selectOption("5");
  await expect(page.locator("#img-status")).toContainText("05:00 solar time (set)", { timeout: 20_000 });
  await page.locator("#img-tab-optical").click();
  await expect(page.locator("#img-opt-sat option:checked")).toHaveText("Optical-1");
  await expect(page.locator("#img-size")).toHaveValue("800");
});

test("a sensor's type is set in its properties", async ({ page }) => {
  await openImaging(page);
  await page.locator("#imaging-modal-close").click();
  await page.locator(".tree-item", { hasText: "IR-1" }).first().click();
  await page.evaluate(() => { for (const toggle of document.querySelectorAll<HTMLElement>(".tree-item")) if (toggle.textContent?.includes("Longwave IR")) toggle.click(); });
  await expect(page.locator("#prop-sensor-type")).toHaveValue("lwir");
  await expect(page.locator("#prop-sensor-netd")).toHaveValue("50");
  await expect(page.locator("#prop-sensor-focal")).toHaveValue("2");
  await expect(page.locator("#sensor-camera-derived")).toContainText(/f\/2\.9 +IFOV 10 µrad +Q 1\.43[^]*520 km: GSD 5\.2 m/);
  await page.locator("#prop-sensor-type").selectOption("sar");
  await expect(page.locator("#sensor-camera-group")).toBeHidden();
  await page.locator("#prop-sensor-type").selectOption("mwir");
  await expect(page.locator("#prop-sensor-netd")).toHaveValue("");
  await expect(page.locator("#prop-sensor-adv-gsd-wavelength")).toHaveValue("4250");
});

test("settings fold into sections that say what is set, show what was changed, and can be reset", async ({ page }) => {
  await openImaging(page);
  const camera = page.locator(".img-section", { has: page.locator("#img-opt-aperture") }), weather = page.locator(".img-section", { has: page.locator("#img-opt-cloud") });
  await expect(page.locator("#img-opt-aperture")).toBeHidden();
  await expect(camera.locator(".img-section-brief")).toHaveText("1.1 m aperture · 13.3 m focal length · 8 µm");
  await expect(camera.getByRole("button", { name: "Reset Camera" })).toBeHidden();
  await openSection(page, "Camera");
  await page.locator("#img-opt-aperture").fill("2");
  await page.locator("#img-opt-aperture").blur();
  await expect(camera).toHaveClass(/changed/);
  await camera.getByRole("button", { name: "Reset Camera" }).click();
  await expect(page.locator("#img-opt-aperture")).toHaveValue("1.1");
  await expect(camera).not.toHaveClass(/changed/);
  // A choice above sets a section's fields, and goes back with them.
  await page.locator("#img-weather").selectOption("cloud");
  await expect(weather).toHaveClass(/changed/);
  await weather.getByRole("button", { name: "Reset Weather and air" }).click();
  await expect(page.locator("#img-weather")).toHaveValue("clear");
  await expect(page.locator("#img-opt-cloud")).toHaveValue("0");
  // What a sensor brings is not a change.
  await page.locator("#img-tab-ir").click();
  await page.locator("#img-ir-band").selectOption("mwir");
  const thermal = page.locator(".img-section", { has: page.locator("#img-ir-netd") });
  await expect(thermal.locator(".img-section-brief")).toHaveText("0.5 m aperture · 2 m focal length · 14 µm");
  await expect(thermal).not.toHaveClass(/changed/);
  // An open section is open the next time.
  await openImaging(page);
  await expect(page.locator("#img-opt-aperture")).toBeVisible();
});

test("infrared pictures make a video and a live view, which opens again as infrared", async ({ page }) => {
  await openImaging(page);
  await page.locator("#img-target").selectOption({ index: 0 });
  await page.locator("#img-tab-ir").click();
  await page.locator("#btn-img-pass").click();
  await expect(page.locator("#img-status")).toContainText("LONGWAVE IR", { timeout: 20_000 });
  await expect(page.locator("#img-canvas")).not.toHaveClass(/stale/);
  await openSection(page, "Video");
  await page.locator("#img-video-span").fill("1");
  await page.locator("#img-video-fps").fill("3");
  await page.locator("#btn-img-video").click();
  await expect(page.locator("#img-status")).toContainText("3 frames", { timeout: 40_000 });
  expect(await tones(page)).toBeGreaterThan(40);
  await page.locator("#btn-img-live").click();
  const view = page.locator(".live-view");
  await expect.poll(async () => Number(await view.locator("canvas").getAttribute("data-frames")), { timeout: 20_000 }).toBeGreaterThan(0);
  await expect(view.locator(".live-view-caption")).toContainText(/-?\d+ to -?\d+ °C/);
  await view.hover();
  await view.locator(".live-view-restore").click();
  await expect(page.locator("#imaging-modal")).toBeVisible();
  await expect(page.locator("#img-tab-ir")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#img-size")).toHaveValue("3000");
});

test("a live view from an infrared satellite looks through its thermal sensor", async ({ page }) => {
  await openImaging(page);
  await page.locator("#imaging-modal-close").click();
  await page.locator(".tree-item", { hasText: "IR-1" }).first().click({ button: "right" });
  await page.getByText("Live View", { exact: true }).filter({ visible: true }).first().click();
  const view = page.locator(".live-view");
  await expect.poll(async () => Number(await view.locator("canvas").getAttribute("data-frames")), { timeout: 20_000 }).toBeGreaterThan(0);
  await expect(view.locator(".live-view-caption")).toContainText("°C");
  await view.hover();
  await view.locator(".live-view-restore").click();
  await expect(page.locator("#img-tab-ir")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#img-target option:checked")).toHaveText("Boresight: Longwave IR");
});

test("heat events show in the infrared, with which of them the sensor finds", async ({ page }) => {
  await openImaging(page, "rural");
  await page.locator("#img-target").selectOption({ index: 0 });
  await page.locator("#img-tab-ir").click();
  await page.locator("#btn-img-pass").click();
  await page.locator("#img-ir-band").selectOption("mwir");
  await page.locator("#img-ir-event").selectOption("all");
  const status = page.locator("#img-status");
  await expect(status).toContainText(/SEEN +Fuel explosion +3\.5 GW/, { timeout: 20_000 });
  await expect(status).toContainText(/Campfire +25 kW/);
  expect((await status.innerText()).match(/^(NOT )?SEEN/gm)).toHaveLength(7);
  const green = () => page.locator("#img-canvas").evaluate((canvas: HTMLCanvasElement) => { const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height); let count = 0; for (let k = 0; k < data.length; k += 4) if (data[k + 1]! > data[k]! + 60) count += 1; return count; });
  expect(await green()).toBeGreaterThan(100);
  await openSection(page, "Ground heat");
  await page.locator("#img-ir-event-marks").uncheck();
  expect(await green()).toBe(0);
  // A ten-thousandth of a campfire.
  await page.locator("#img-ir-event").selectOption("campfire");
  await page.locator("#img-ir-event-size").fill("0.01");
  await page.locator("#img-ir-event-size").blur();
  await expect(status).toContainText(/Campfire +2\.5 W/, { timeout: 20_000 });
});

test("detail coarsens with altitude in the infrared, and an enlarged camera is always said to be one", async ({ page }) => {
  const scenario = JSON.parse(readFileSync("examples/synthetic-imagery.json", "utf8")), text = JSON.stringify(scenario).replaceAll('"semiMajorAxisM":6898137', '"semiMajorAxisM":14378137');
  expect(text).not.toBe(JSON.stringify(scenario));
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await page.locator("#scenario-file").setInputFiles({ name: "high.json", mimeType: "application/json", buffer: Buffer.from(text) });
  await expect(page.locator(".tree-item", { hasText: "IR-1" })).toBeVisible();
  await page.evaluate(() => { document.querySelector<HTMLSelectElement>("#img-scene")!.value = "rural"; document.querySelector<HTMLElement>('[data-action="open-imaging"]')!.click(); });
  await page.locator("#img-target").selectOption({ index: 0 });
  await page.locator("#img-tab-ir").click();
  await page.locator("#btn-img-pass").click();
  const status = page.locator("#img-status"), gsd = async () => Number(/GSD ([\d.]+) m/.exec(await status.innerText())![1]);
  // 10 µrad from 8000 km or more.
  await expect(status).toContainText(/GSD \d/, { timeout: 30_000 });
  await expect(page.locator("#img-ir-fit")).not.toBeChecked();
  expect(await gsd()).toBeGreaterThan(75);
  await expect(status).not.toContainText("enlarged");
  await openSection(page, "Thermal camera");
  await page.locator("#img-ir-fit").check();
  await expect(status).toContainText(/Camera enlarged ×\d.*m mirror/, { timeout: 30_000 });
  expect(await gsd()).toBeLessThan(20);
  await page.locator("#img-tab-optical").click();
  await page.locator("#btn-img-pass").click();
  // The optical camera is as set too, until it is asked to grow.
  await expect(status).toContainText(/GSD [\d.]+ m  diffraction limit [\d.]+ m[^]*MTF at Nyquist 0\.17  SNR \d+/, { timeout: 30_000 });
  expect(await gsd()).toBeGreaterThan(4.5);
  await expect(status).not.toContainText("enlarged");
  await openSection(page, "Camera");
  await page.locator("#img-opt-fit").check();
  await expect(status).toContainText(/Camera enlarged ×\d.*m mirror/, { timeout: 30_000 });
});

test("a camera is sized by aperture, focal length and pitch, and the status says what quality that buys", async ({ page }) => {
  await openImaging(page, "rural");
  await page.locator("#img-target").selectOption({ index: 0 });
  await page.locator("#btn-img-pass").click();
  const status = page.locator("#img-status"), number = async (pattern: RegExp) => Number(pattern.exec(await status.innerText())?.[1]);
  await expect(status).toContainText(/NIIRS \d/, { timeout: 30_000 });
  const gsd = /GSD ([\d.]+) m/, snr = /SNR ([\d.]+) \(7/, niirs = /NIIRS ([\d.]+)/, before = { gsd: await number(gsd), niirs: await number(niirs) };
  await openSection(page, "Camera");
  await expect(page.locator("#img-opt-derived")).toContainText(/f\/12\.1 +IFOV 0\.602 µrad +Q 0\.85/);
  await page.locator("#img-opt-focal").fill("6.65");
  await expect(page.locator("#img-opt-derived")).toContainText("IFOV 1.2 µrad");
  await page.locator("#img-opt-focal").blur();
  await expect.poll(async () => await number(gsd) / before.gsd, { timeout: 30_000 }).toBeCloseTo(2, 1);
  expect(await number(niirs)).toBeLessThan(before.niirs - 0.4);
  // With the time set, twice the aperture gathers four times the light.
  await openSection(page, "Sun and exposure");
  await page.locator("#img-opt-exposure").selectOption("set");
  await page.locator("#img-opt-integration").fill("0.1");
  await page.locator("#img-opt-integration").blur();
  await expect(status).toContainText("Exposure 0.1 ms", { timeout: 30_000 });
  const dim = await number(snr);
  await page.locator("#img-opt-aperture").fill("2.2");
  await page.locator("#img-opt-aperture").blur();
  await expect.poll(async () => await number(snr) / dim, { timeout: 30_000 }).toBeGreaterThan(1.8);
});
