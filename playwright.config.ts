import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/browser",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: "list",
  use: {
    baseURL: "http://127.0.0.1:4173",
    // Existing specs run on the simplified frames without the launch prompt;
    // They use the Advanced view; tests/browser/detail-level.spec.ts covers Simple.
    // tests/browser/classic-frames.spec.ts clears this to exercise the prompt.
    storageState: { cookies: [], origins: [{ origin: "http://127.0.0.1:4173", localStorage: [{ name: "sim95.frames", value: "simplified" }, { name: "sim95.detailLevel", value: "advanced" }] }] },
    browserName: "chromium",
    viewport: { width: 1440, height: 1000 },
    // Drawing 3D in software is several times slower: Macs use their own graphics chip.
    launchOptions: { args: process.platform === "darwin" ? ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"] : ["--use-angle=swiftshader"] },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npm run preview -- --port 4173 --strictPort",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: false,
  },
});
