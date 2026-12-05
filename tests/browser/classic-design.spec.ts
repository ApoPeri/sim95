import { expect, test } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";
import type { Mission } from "../../src/core/types.ts";
import type { ClassicContext } from "../../src/app/classic-context.ts";
import type { Selection, WorkbenchEvent } from "../../src/app/context.ts";

declare global {
  interface Window {
    designHarness: { mission(): Mission; action(name: string): void; report: string; commits: number; tick(): void; abort(): void };
  }
}

let server: ViteDevServer;
let url: string;
test.beforeAll(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0, open: false } });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") throw new Error("Missing development server address");
  url = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await server?.close(); });
test.beforeEach(async ({ page }) => {
  await page.route("**/src/app/classic-main.ts", route => route.fulfill({ contentType: "text/javascript", body: "" }));
  await page.goto(url);
  await page.evaluate(async () => {
    const designPath = "/src/app/panels/classic-design.ts";
    const missionPath = "/src/core/scenario/mission.ts";
    const storePath = "/src/app/mission-store.ts";
    const { initClassicDesign } = await import(designPath);
    const { createDefaultMission } = await import(missionPath);
    const { MissionStore } = await import(storePath);
    const store = new MissionStore(createDefaultMission(946728000));
    const abort = new AbortController();
    const listeners = new Set<(event: WorkbenchEvent) => void>();
    const actions = new Map<string, () => void>();
    let selection: Selection = { kind: "satellite", satelliteId: "satellite-1", stationId: "station-1", moverId: null, sensorId: null };
    const emit = (event: WorkbenchEvent): void => { for (const listener of listeners) listener(event); };
    window.designHarness = { mission: () => store.mission, action: name => actions.get(name)!(), report: "", commits: 0, tick: () => emit("time"), abort: () => abort.abort() };
    const context: ClassicContext = {
      signal: abort.signal, getMission: () => store.mission, getTimeUnixS: () => store.mission.epochUnixS,
      getSnapshot: () => { throw new Error("Design must not request a simulation snapshot"); },
      getSelection: () => selection,
      commitMission: (mission, message) => { store.commit(mission); window.designHarness.commits++; emit("mission"); window.designHarness.report = message; },
      selectAsset: (kind, id) => { selection = { ...selection, kind, ...(kind === "satellite" ? { satelliteId: id } : kind === "mover" ? { moverId: id } : { stationId: id }), sensorId: null }; emit("selection"); },
      selectSensor: sensorId => { selection = { ...selection, sensorId }; emit("selection"); },
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      report: message => { window.designHarness.report = message; },
      registerAction: (name, action) => { actions.set(name, action); },
      runAction: name => { actions.get(name)?.(); },
      showResults: () => {}, showTab: () => {}, requestDraw: () => {}, setCoverage: () => {}, setFoldEnabled: () => 0, setNetworkEdges: () => {}, focusAsset: () => {}, getRfFootprintStats: () => null,
      getFieldFootprintStats: () => null, setSimulationTime: () => {}, setTargetPasses: () => {},
      getStudyBase: () => store.mission, selectStudyCase: () => {}, getStudyParameters: () => ({}), setStudyParameter: () => {}, applyStudyView: () => {}, captureStudyView: () => ({}),
    };
    initClassicDesign(context);
  });
});

test("tree expands and sensor Apply uses half-angle units, preserves drafts during time ticks, rejects invalid pointing atomically, applies radar scans and axe-blade geometry", async ({ page }) => {
  const satellite = page.locator('.tree-item[data-id="satellite-4"]');
  await expect(satellite).toHaveAttribute("aria-expanded", "false");
  await satellite.locator(".tree-expander").click();
  await page.locator('.tree-item[data-id="sensor-4"]').click();
  await expect(page.locator("#props-sensor")).toBeVisible();
  await page.locator("#prop-sensor-halfangle").fill("40");
  await page.evaluate(() => window.designHarness.tick());
  await expect(page.locator("#prop-sensor-halfangle")).toHaveValue("40");
  await page.locator("#btn-apply-sensor").click();
  const geometry = await page.evaluate(() => window.designHarness.mission().satellites[3]!.sensors[0]!.geometry);
  expect(geometry.shape).toBe("cone");
  if (geometry.shape === "cone") expect(geometry.halfAngleRad).toBeCloseTo(40 * Math.PI / 180, 12);
  await page.locator("#prop-sensor-shape").selectOption("rect");
  await page.locator("#prop-sensor-crossangle").fill("15");
  await page.locator("#prop-sensor-pointing").selectOption("custom");
  await page.locator("#prop-sensor-el").fill("-60");
  await page.locator("#prop-sensor-az").fill("20");
  await page.locator("#btn-apply-sensor").click();
  const payload = await page.evaluate(() => window.designHarness.mission().satellites[3]!.sensors[0]!);
  expect(payload.geometry.shape).toBe("rectangular");
  expect(payload.pointing.mode).toBe("custom");
  if (payload.pointing.mode === "custom") expect(payload.pointing.offNadirRad).toBeCloseTo(Math.PI / 6, 12);
  await page.locator("#prop-sensor-pointing").selectOption("radar");
  const before = await page.evaluate(() => JSON.stringify(window.designHarness.mission()));
  await page.locator("#prop-sensor-sweeprate").fill("10");
  await page.locator("#btn-apply-sensor").click();
  expect(await page.evaluate(() => window.designHarness.report)).toContain("rateRadS");
  expect(await page.evaluate(() => JSON.stringify(window.designHarness.mission()))).toBe(before);
  await page.locator("#prop-sensor-sweeprate").fill("0.1");
  await page.locator("#btn-apply-sensor").click();
  const radar = await page.evaluate(() => window.designHarness.mission().satellites[3]!.sensors[0]!.pointing);
  expect(radar.mode).toBe("radar");
  if (radar.mode === "radar") expect(radar.rateRadS).toBe(0.1);
  await page.locator("#prop-sensor-pointing").selectOption("nadir");
  await page.locator("#prop-sensor-shape").selectOption("axeBlade");
  await page.locator("#btn-apply-sensor").click();
  expect(await page.evaluate(() => window.designHarness.mission().satellites[3]!.sensors[0]!.geometry.shape)).toBe("axeBlade");
});

test("constellation creation, strict Walker generation, bulk sensors, rename, duplicate and cascade delete", async ({ page }) => {
  page.once("dialog", dialog => dialog.accept("Study"));
  await page.locator("#btn-add-constellation").click();
  await expect(page.locator("#props-constellation")).toBeVisible();
  await page.locator("#walker-t").fill("6");
  await page.locator("#walker-p").fill("2");
  await page.locator("#walker-f").fill("1");
  await page.locator("#btn-generate-walker").click();
  expect(await page.evaluate(() => window.designHarness.mission().satellites.length)).toBe(14);
  await expect(page.locator("#prop-const-satcount")).toHaveText("6");
  await page.locator("#walker-t").fill("7");
  const before = await page.evaluate(() => window.designHarness.commits);
  await page.locator("#btn-generate-walker").click();
  expect(await page.evaluate(() => window.designHarness.commits)).toBe(before);
  expect(await page.evaluate(() => window.designHarness.report)).toContain("multiple of planes");
  await page.locator("#prop-const-sensor-halfangle").fill("20");
  await page.locator("#btn-apply-const-sensors").click();
  const angles = await page.evaluate(() => window.designHarness.mission().satellites.filter(item => item.groupId !== null && item.groupId !== "group-1").map(item => item.sensors[0]!.geometry));
  for (const geometry of angles) {
    expect(geometry.shape).toBe("cone");
    if (geometry.shape === "cone") expect(geometry.halfAngleRad).toBeCloseTo(Math.PI / 9, 12);
  }
  await page.locator("#prop-const-name").fill("Renamed Study");
  await page.locator("#prop-const-sat-color").fill("#ff8800");
  await page.locator("#btn-apply-constellation").click();
  await page.evaluate(() => window.designHarness.action("duplicate"));
  expect(await page.evaluate(() => window.designHarness.mission().groups.length)).toBe(3);
  expect(await page.evaluate(() => window.designHarness.mission().satellites.length)).toBe(20);
  expect(await page.evaluate(() => window.designHarness.mission().groups.map(group => group.name))).toContain("Renamed Study-copy");
  const ids = await page.evaluate(() => window.designHarness.mission().satellites.flatMap(item => [item.id, ...item.sensors.map(payload => payload.id)]));
  expect(new Set(ids).size).toBe(ids.length);
  await page.evaluate(() => window.designHarness.action("delete"));
  expect(await page.evaluate(() => window.designHarness.report)).toBe("Deleted");
  expect(await page.evaluate(() => window.designHarness.mission().groups.length)).toBe(2);
  expect(await page.evaluate(() => window.designHarness.mission().satellites.length)).toBe(14);
});

test("Insert and Edit menu actions follow the legacy defaults, context-menu variants prompt, and select-all deletion clears the mission", async ({ page }) => {
  await page.evaluate(() => {
    const answers = ["Renamed Sat", "New Target", "12", "34"];
    window.prompt = () => answers.shift() ?? null;
    window.confirm = () => true;
    window.designHarness.action("add-satellite");
    window.designHarness.action("add-sensor");
    window.designHarness.action("rename");
    window.designHarness.action("duplicate");
  });
  const [asset, copy] = await page.evaluate(() => window.designHarness.mission().satellites.slice(8));
  expect(asset!.name).toBe("Renamed Sat");
  expect(asset!.groupId).toBe("group-1");
  expect(asset!.orbit.semiMajorAxisM).toBe(6878137);
  expect(asset!.orbit.eccentricity).toBe(0);
  expect(asset!.sensors.map(item => item.name)).toEqual(["Sensor", "Sensor-2"]);
  expect(asset!.sensors[1]!.constraints?.minimumElevationRad).toBeCloseTo(5 * Math.PI / 180, 12);
  expect(copy!.name).toBe("Renamed Sat-copy");
  expect(copy!.orbit.meanAnomalyRad - asset!.orbit.meanAnomalyRad).toBeCloseTo(0.1, 12);
  expect(copy!.sensors[0]!.id).not.toBe(asset!.sensors[0]!.id);

  await page.locator('.tree-item[data-id="group-1"]').click();
  await page.evaluate(() => { window.prompt = () => "Context Sat"; window.designHarness.action("context-add-satellite"); });
  const context = await page.evaluate(() => window.designHarness.mission().satellites.at(-1)!);
  expect(context.name).toBe("Context Sat");
  expect(context.orbit.semiMajorAxisM).toBe(7000000);

  await page.evaluate(() => {
    const answers = ["New Target", "12", "34"];
    window.prompt = () => answers.shift() ?? null;
    window.designHarness.action("add-target");
  });
  const target = await page.evaluate(() => window.designHarness.mission().stations[3]!);
  expect(target.name).toBe("New Target");
  expect(target.position.latitudeRad).toBeCloseTo(12 * Math.PI / 180, 12);
  const alerted = await page.evaluate(() => {
    let message = "";
    window.alert = text => { message = String(text); };
    window.designHarness.action("add-sensor");
    return message;
  });
  expect(alerted).toBe("Select a satellite, target, or mover first.");
  await page.evaluate(() => window.designHarness.action("duplicate"));
  const duplicateTarget = await page.evaluate(() => window.designHarness.mission().stations[4]!);
  expect(duplicateTarget.name).toBe("New Target-copy");
  expect(duplicateTarget.position.latitudeRad).toBeCloseTo(13 * Math.PI / 180, 12);

  const counts = await page.evaluate(() => ({ satellites: window.designHarness.mission().satellites.length, stations: window.designHarness.mission().stations.length }));
  await page.evaluate(() => { window.designHarness.action("selectall"); window.designHarness.action("duplicate"); });
  expect(await page.evaluate(() => window.designHarness.mission().satellites.length)).toBe(counts.satellites * 2);
  expect(await page.evaluate(() => window.designHarness.mission().stations.length)).toBe(counts.stations * 2);
  await page.evaluate(() => { window.designHarness.action("selectall"); window.designHarness.action("delete"); });
  expect(await page.evaluate(() => window.designHarness.mission().satellites.length)).toBe(0);
  expect(await page.evaluate(() => window.designHarness.mission().stations.length)).toBe(0);
});

test("satellite and target Apply reject invalid edits without mutation and abort removes button handlers", async ({ page }) => {
  await page.locator("#prop-sma").fill("7100");
  await page.locator("#prop-epoch").fill("2024-01-02T03:04:05");
  await page.locator("#btn-apply-sat").click();
  expect(await page.evaluate(() => window.designHarness.mission().satellites[0]!.orbit.semiMajorAxisM)).toBe(7100000);
  expect(await page.evaluate(() => window.designHarness.mission().satellites[0]!.orbit.epochUnixS)).toBe(Date.parse("2024-01-02T03:04:05Z") / 1000);
  await page.locator("#prop-sma").fill("10");
  const before = await page.evaluate(() => window.designHarness.commits);
  await page.locator("#btn-apply-sat").click();
  expect(await page.evaluate(() => window.designHarness.commits)).toBe(before);
  await page.locator('.tree-item[data-id="station-1"]').click();
  await page.locator("#prop-lat").fill("91");
  await page.locator("#btn-apply-target").click();
  expect(await page.evaluate(() => window.designHarness.commits)).toBe(before);
  await page.locator("#prop-lat").fill("45");
  await page.locator("#prop-lon").fill("-120");
  await page.locator("#btn-apply-target").click();
  expect(await page.evaluate(() => window.designHarness.mission().stations[0]!.position.latitudeRad)).toBeCloseTo(Math.PI / 4, 12);
  await page.evaluate(() => window.designHarness.abort());
  await page.locator("#prop-lat").fill("0");
  await page.locator("#btn-apply-target").click();
  expect(await page.evaluate(() => window.designHarness.mission().stations[0]!.position.latitudeRad)).toBeCloseTo(Math.PI / 4, 12);
});
