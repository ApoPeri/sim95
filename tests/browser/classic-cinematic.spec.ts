import { expect, test } from "@playwright/test";
import { pauseAtStart, pinWallClock } from "./fixtures.ts";

const script = {
  format: "sim95-cinematic",
  version: 1,
  title: "Browser test",
  scenario: {
    epoch: "2026-03-20T12:00:00Z",
    satellites: [{ id: "iss", name: "ISS", orbit: { altitudeKm: 420, inclinationDeg: 51.6 }, sensors: [{ halfAngleDeg: 30 }] }],
    groundStations: [{ id: "gs", name: "Station", latDeg: 0, lonDeg: 0 }],
  },
  timeline: {
    durationS: 4,
    keyframes: [
      { at: 0, rate: 0, simTime: "2026-03-20T13:00:00Z", camera: { type: "orbit", target: "iss", rangeKm: 800 }, caption: { text: "Hello orbit", durationS: 10 }, select: "iss", layers: { names: false } },
    ],
  },
};

test.beforeEach(async ({ page }) => {
  await pinWallClock(page);
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await pauseAtStart(page);
  await page.locator('[data-menu="camera"]').click();
  await page.locator('[data-menu="camera"] [data-action="camera-editor"]').click();
  await page.locator("#btn-cinematic-paste").click();
});

test("a pasted cinematic script replaces the scenario and drives time, camera, selection, layers and captions", async ({ page }) => {
  await page.locator("#cinematic-source").fill(JSON.stringify(script));
  await page.locator("#btn-cinematic-run").click();
  await expect(page.locator("#cinematic-status")).toContainText('Playing "Browser test"');
  await expect(page.locator("#cinematic-caption")).toBeVisible();
  await expect(page.locator("#cinematic-caption")).toHaveText("Hello orbit");
  await expect(page.locator("#sim-time")).toHaveAttribute("datetime", "2026-03-20T13:00:00.000Z");
  await expect(page.locator("#object-tree .tree-item.selected")).toContainText("ISS");
  await expect(page.locator("#show-names")).not.toBeChecked();
  const eci = JSON.parse((await page.locator("#canvas-container").getAttribute("data-eci"))!) as { positionM: number[] };
  const camera = await page.evaluate(() => (window as unknown as { __viewer: { captureCamera(): { position: number[] } } }).__viewer.captureCamera().position);
  const satellite = [eci.positionM[0]! / 6378137, eci.positionM[2]! / 6378137, -eci.positionM[1]! / 6378137];
  expect(Math.hypot(camera[0]! - satellite[0]!, camera[1]! - satellite[1]!, camera[2]! - satellite[2]!) * 6378.137).toBeCloseTo(800, 0);
  await expect(page.locator("#cinematic-status")).toContainText('Finished "Browser test"', { timeout: 10000 });
  await expect(page.locator("#cinematic-caption")).toBeHidden();
});

test("invalid scripts report the JSON path and leave the scenario untouched", async ({ page }) => {
  const title = await page.title();
  await page.locator("#cinematic-source").fill(JSON.stringify({ ...script, timeline: { ...script.timeline, keyframes: [{ at: 0, camera: { type: "orbit", target: "nope" } }] } }));
  await page.locator("#btn-cinematic-run").click();
  await expect(page.locator("#cinematic-status")).toContainText('$.timeline.keyframes[0].camera.target: unknown satellite, ground station or mover "nope"');
  await expect(page).toHaveTitle(title);
  await expect(page.locator("#btn-cinematic-stop")).toBeDisabled();
});

test("the camera cannot be placed inside the Earth by a script or a direct camera move", async ({ page }) => {
  const polarRatio = 6356752.314245179 / 6378137;
  const scaledRadius = ([x, y, z]: number[]): number => Math.hypot(x!, z!, y! / polarRatio);
  const underground = {
    ...script,
    timeline: { durationS: 4, keyframes: [{ at: 0, rate: 0, camera: { type: "orbit", target: "gs", rangeKm: 3000, azimuthDeg: 0, elevationDeg: -85 } }] },
  };
  await page.locator("#cinematic-source").fill(JSON.stringify(underground));
  await page.locator("#btn-cinematic-run").click();
  await expect(page.locator("#cinematic-status")).toContainText('Playing "Browser test"');
  const scripted = await page.evaluate(() => (window as unknown as { __viewer: { captureCamera(): { position: number[] } } }).__viewer.captureCamera().position);
  expect(scaledRadius(scripted)).toBeGreaterThanOrEqual(1);
  const moved = await page.evaluate(() => {
    const viewer = (window as unknown as { __viewer: { applyCamera(view: { position: number[]; target: number[]; up: number[] }): void; captureCamera(): { position: number[] } } }).__viewer;
    const results: number[][] = [];
    for (const position of [[0, 0, 0], [0.2, 0, 0], [0, 0.99, 0], [-0.5, 0.1, 0.2]]) {
      viewer.applyCamera({ position, target: [0, 0, 0], up: [0, 1, 0] });
      results.push(viewer.captureCamera().position);
    }
    return results;
  });
  for (const position of moved) expect(scaledRadius(position)).toBeGreaterThanOrEqual(1);
});
