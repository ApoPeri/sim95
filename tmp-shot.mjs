import { chromium } from "@playwright/test";
const out = process.argv[2];
const b = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const page = await b.newPage({ viewport: { width: 1200, height: 900 } });
await page.goto("http://localhost:59289/");
await page.waitForFunction(() => window.__viewer?.earthUniforms?.normalMap?.value?.image, null, { timeout: 60000 });
await page.evaluate(() => {
  document.querySelector('[data-id="satellite-3"][data-type="satellite"]').click();
});
await page.waitForTimeout(800);
for (const [name, el] of [["nadir", 89], ["oblique", 25]]) {
  await page.evaluate((elev) => {
    document.querySelector('[data-menu="camera"]').click();
    document.querySelector('[data-menu="camera"] [data-action="camera-editor"]').click();
    document.querySelector("#btn-cinematic-paste").click();
    const src = document.querySelector("#cinematic-source");
    src.value = JSON.stringify({ format: "sim95-cinematic", version: 1, title: "Shot", timeline: { durationS: 600, loop: true, keyframes: [{ at: 0, rate: 0, camera: { type: "orbit", target: "satellite-3", rangeKm: 2600, elevationDeg: elev }, select: "satellite-3" }] } });
    src.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#btn-cinematic-run").click();
  }, el);
  await page.waitForTimeout(3000);
  await page.screenshot({ path: `${out}/cutout-${name}.png`, clip: { x: 150, y: 60, width: 780, height: 620 } });
}
await b.close();
