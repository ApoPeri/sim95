import { expect, test } from "@playwright/test";

test("classic sensor contacts use the observer/target pickers and export structured UTC results", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  await page.locator('[data-tab="analysis"]').click();
  await expect(page.locator("#analysis-observer-picker .analysis-picker-group-header")).toHaveCount(1);
  await expect(page.locator("#analysis-target-picker .analysis-picker-group-header")).toHaveCount(3);
  await page.locator("#btn-run-analysis").click();
  await expect(page.locator("#classic-status")).toContainText("Select at least one sensor-bearing observer");
  await page.locator("#analysis-observer-picker .analysis-picker-group-header input").check();
  await page.locator("#analysis-target-picker .analysis-picker-group").filter({ hasText: "Ground Targets" }).locator(".analysis-picker-group-header input").check();
  await expect(page.locator("#analysis-target-count")).toHaveText("(3)");
  await page.locator("#analysis-duration").fill("2");
  await page.locator("#analysis-step").fill("60");
  await page.locator("#btn-run-analysis").click();
  await expect(page.locator("#results-modal-output")).toContainText("Contact Analysis Report");
  await expect(page.locator("#results-modal-output")).toContainText("Target: Ground");
  await page.locator("#results-modal-close-btn").click();
  await page.locator("#results-csv-btn").click();
  await expect(page.locator("#csv-modal-output")).toContainText("target_kind,target_id,target_name,observer_id");
  await page.locator("#csv-modal-close-btn").click();
  expect(errors).toEqual([]);
});

test("classic global coverage completes and reports the equal-area grid", async ({ page }) => {
  await page.goto("/");
  await page.locator('[data-tab="analysis"]').click();
  await page.locator("#coverage-region").selectOption("global");
  await page.locator("#coverage-duration").fill("0.5");
  await page.locator("#coverage-step").fill("600");
  await page.locator("#coverage-resolution").fill("3");
  await page.locator("#btn-run-coverage").click();
  await expect(page.locator("#results-modal-output")).toContainText("Sampled coverage", { timeout: 20000 });
  await expect(page.locator("#results-modal-output")).toContainText("evaluated by the WebAssembly visibility kernel");
  await page.locator("#results-modal-close-btn").click();
  await page.locator("#results-csv-btn").click();
  await expect(page.locator("#csv-modal-output")).toContainText(",-90,90,-180,180,");
});

test("classic network links stay drawn while the simulation plays", async ({ page }) => {
  await page.goto("/");
  await page.locator('[data-tab="links"]').click();
  await expect(page.locator("#links-count")).toContainText("visible");
  const before = await page.locator("#links-count").textContent();
  await page.locator("#btn-play").click();
  await expect(page.locator("#links-count")).not.toHaveText(before ?? "");
  await expect(page.locator("#links-count")).toContainText("visible");
  await expect(page.locator("#links-count")).not.toContainText("Evaluate");
  await page.locator("#btn-pause").click();
});

test("classic contact cancellation ignores even a late response from the terminated worker", async ({ page }) => {
  await page.addInitScript(() => {
    class DelayedWorker extends EventTarget {
      postMessage(request: { jobId: number; kind: string; options: unknown; observerIds: string[]; targets: unknown[] }): void {
        const worker = this;
        Object.assign(window, { deliverCancelledAnalysis: () => worker.dispatchEvent(new MessageEvent("message", { data: {
          type: "result", jobId: request.jobId, kind: request.kind, result: { options: request.options, observerIds: request.observerIds, targets: request.targets, windows: [] },
        } })) });
      }
      terminate(): void {}
    }
    Object.assign(window, { Worker: DelayedWorker });
  });
  await page.goto("/");
  await page.locator('[data-tab="analysis"]').click();
  await page.locator("#analysis-observer-picker .analysis-picker-group-header input").check();
  await page.locator("#analysis-target-picker .analysis-picker-group-header input").first().check();
  await page.locator("#btn-run-analysis").click();
  await expect(page.locator("#cancel-analysis")).toBeEnabled();
  await page.locator("#cancel-analysis").click();
  await page.evaluate(() => (window as unknown as { deliverCancelledAnalysis(): void }).deliverCancelledAnalysis());
  await expect(page.locator("#analysis-output")).toContainText("Analysis cancelled");
  await expect(page.locator("#results-csv-btn")).toBeDisabled();
  await expect(page.locator("#results-modal")).toBeHidden();
});
