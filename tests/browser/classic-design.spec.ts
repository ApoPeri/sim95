import { expect, test } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";
import type { Mission } from "../../src/core/types.ts";
import type { ClassicContext } from "../../src/app/classic-context.ts";
import type { Selection, WorkbenchEvent } from "../../src/app/context.ts";

declare global {
  interface Window {
    designHarness: { mission(): Mission; commit(mission: Mission): void; action(name: string): void; report: string; commits: number; tick(): void; abort(): void };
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
    const editsPath = "/src/app/satellite-edits.ts";
    const { initClassicDesign } = await import(designPath);
    const { createDefaultMission } = await import(missionPath);
    const { MissionStore } = await import(storePath);
    const { satelliteEdits } = await import(editsPath);
    const store = new MissionStore(createDefaultMission(946728000));
    const abort = new AbortController();
    const listeners = new Set<(event: WorkbenchEvent) => void>();
    const actions = new Map<string, () => void>();
    let selection: Selection = { kind: "satellite", satelliteId: "satellite-1", stationId: "station-1", moverId: null, sensorId: null };
    const emit = (event: WorkbenchEvent): void => { for (const listener of listeners) listener(event); };
    window.designHarness = { mission: () => store.mission, commit: mission => { store.commit(mission); emit("mission"); }, action: name => actions.get(name)!(), report: "", commits: 0, tick: () => emit("time"), abort: () => abort.abort() };
    const context: ClassicContext = {
      get edits() { return edits; },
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
      getFieldFootprintStats: () => null, setSimulationTime: () => {}, clockRunning: () => false, resumeClock: () => {}, setTargetPasses: () => {}, viewCentre: () => null,
      getStudyBase: () => store.mission, selectStudyCase: () => {}, getStudyParameters: () => ({}), setStudyParameter: () => {}, applyStudyView: () => {}, captureStudyView: () => ({}),
    };
    const edits: ClassicContext["edits"] = satelliteEdits(context);
    initClassicDesign(context);
  });
});

test("tree expands and sensor edits use half-angle units, preserves drafts during time ticks, rejects invalid pointing atomically, applies radar scans and axe-blade geometry", async ({ page }) => {
  const satellite = page.locator('.tree-item[data-id="satellite-4"]');
  await expect(satellite).toHaveAttribute("aria-expanded", "false");
  await satellite.locator(".tree-expander").click();
  await page.locator('.tree-item[data-id="sensor-4"]').click();
  await expect(page.locator("#props-sensor")).toBeVisible();
  await page.locator("#prop-sensor-halfangle").fill("40");
  await page.evaluate(() => window.designHarness.tick());
  await expect(page.locator("#prop-sensor-halfangle")).toHaveValue("40");
  await page.keyboard.press("Tab");
  const geometry = await page.evaluate(() => window.designHarness.mission().satellites[3]!.sensors[0]!.geometry);
  expect(geometry.shape).toBe("cone");
  if (geometry.shape === "cone") expect(geometry.halfAngleRad).toBeCloseTo(40 * Math.PI / 180, 12);
  // Neither a very narrow sensor nor a very wide one is pulled back to a rounder number.
  for (const deg of [0.02, 89.5]) {
    await page.locator("#prop-sensor-halfangle").fill(String(deg));
    await page.keyboard.press("Tab");
    await expect(page.locator("#prop-sensor-halfangle")).toHaveValue(String(deg));
    await expect.poll(() => page.evaluate(() => { const { geometry: own } = window.designHarness.mission().satellites[3]!.sensors[0]!; return own.shape === "cone" ? own.halfAngleRad * 180 / Math.PI : 0; })).toBeCloseTo(deg, 9);
  }
  await page.locator("#prop-sensor-shape").selectOption("rect");
  await page.locator("#prop-sensor-crossangle").fill("15");
  await page.locator("#prop-sensor-pointing").selectOption("custom");
  await page.locator("#prop-sensor-el").fill("-60");
  await page.locator("#prop-sensor-az").fill("20");
  await page.keyboard.press("Tab");
  const payload = await page.evaluate(() => window.designHarness.mission().satellites[3]!.sensors[0]!);
  expect(payload.geometry.shape).toBe("rectangular");
  expect(payload.pointing.mode).toBe("custom");
  if (payload.pointing.mode === "custom") expect(payload.pointing.offNadirRad).toBeCloseTo(Math.PI / 6, 12);
  await page.locator("#prop-sensor-pointing").selectOption("radar");
  const before = await page.evaluate(() => JSON.stringify(window.designHarness.mission()));
  await page.locator("#prop-sensor-sweeprate").fill("10");
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => window.designHarness.report)).toContain("rateRadS");
  expect(await page.evaluate(() => JSON.stringify(window.designHarness.mission()))).toBe(before);
  await page.locator("#prop-sensor-sweeprate").fill("0.1");
  await page.keyboard.press("Tab");
  const radar = await page.evaluate(() => window.designHarness.mission().satellites[3]!.sensors[0]!.pointing);
  expect(radar.mode).toBe("radar");
  if (radar.mode === "radar") expect(radar.rateRadS).toBe(0.1);
  await page.locator("#prop-sensor-pointing").selectOption("nadir");
  await page.locator("#prop-sensor-shape").selectOption("axeBlade");
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => window.designHarness.mission().satellites[3]!.sensors[0]!.geometry.shape)).toBe("axeBlade");
});

test("constellation creation, strict Walker generation, bulk sensors, rename, duplicate and cascade delete", async ({ page }) => {
  page.on("dialog", () => { throw new Error("Adding, generating and deleting need no dialogs"); });
  await page.locator("#btn-add-constellation").click();
  await expect(page.locator("#prop-name")).toBeFocused();
  await page.keyboard.type("Study");
  await page.keyboard.press("Enter");
  expect(await page.evaluate(() => window.designHarness.mission().groups.at(-1)!.name)).toBe("Study");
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
  await page.keyboard.press("Tab");
  const angles = await page.evaluate(() => window.designHarness.mission().satellites.filter(item => item.groupId !== null && item.groupId !== "group-1").map(item => item.sensors[0]!.geometry));
  for (const geometry of angles) {
    expect(geometry.shape).toBe("cone");
    if (geometry.shape === "cone") expect(geometry.halfAngleRad).toBeCloseTo(Math.PI / 9, 12);
  }
  await page.locator("#prop-name").fill("Renamed Study");
  await page.locator("#prop-const-sat-color").fill("#ff8800");
  await page.keyboard.press("Tab");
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

test("Insert adds each object at once with its name ready to edit, and select-all deletion clears the mission", async ({ page }) => {
  page.on("dialog", () => { throw new Error("Adding, naming and deleting need no dialogs"); });
  const name = page.locator("#prop-name");
  const act = (action: string) => page.evaluate(value => window.designHarness.action(value), action);
  await act("add-satellite");
  await expect(name).toBeFocused();
  await expect(name).toHaveValue("Sat-9");
  await page.keyboard.type("Renamed Sat");
  await page.keyboard.press("Enter");
  await act("duplicate");
  const [asset, copy] = await page.evaluate(() => window.designHarness.mission().satellites.slice(8));
  expect(asset!.name).toBe("Renamed Sat");
  expect(asset!.groupId).toBe("group-1");
  expect(asset!.orbit.semiMajorAxisM).toBe(6878137);
  expect(asset!.orbit.eccentricity).toBe(0);
  expect(copy!.name).toBe("Renamed Sat-copy");
  expect(copy!.orbit.meanAnomalyRad - asset!.orbit.meanAnomalyRad).toBeCloseTo(0.1, 12);
  expect(copy!.sensors[0]!.id).not.toBe(asset!.sensors[0]!.id);

  await act("add-sensor");
  await expect(page.locator("#props-sensor")).toBeVisible();
  await expect(name).toHaveValue("Sensor-2");
  const sensors = await page.evaluate(() => window.designHarness.mission().satellites.at(-1)!.sensors);
  expect(sensors.map(item => item.name)).toEqual(["Sensor", "Sensor-2"]);
  expect(sensors[1]!.constraints?.minimumElevationRad).toBeCloseTo(5 * Math.PI / 180, 12);

  // Escape and a blank name both keep the old one.
  await act("rename");
  await name.fill("Dropped");
  await name.press("Escape");
  await expect(name).toHaveValue("Sensor-2");
  await name.fill("");
  await name.press("Enter");
  await expect(name).toHaveValue("Sensor-2");

  await act("add-target");
  await page.keyboard.type("New Target");
  await page.locator("#prop-lat").fill("12");
  await page.locator("#prop-lon").fill("34");
  await page.keyboard.press("Tab");
  const target = await page.evaluate(() => window.designHarness.mission().stations[3]!);
  expect(target.name).toBe("New Target");
  expect(target.position.latitudeRad).toBeCloseTo(12 * Math.PI / 180, 12);
  expect(target.position.longitudeRad).toBeCloseTo(34 * Math.PI / 180, 12);
  await act("add-sensor");
  expect(await page.evaluate(() => window.designHarness.report)).toContain("Select a satellite first");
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

test("a mover's waypoints are edited in a table", async ({ page }) => {
  await page.locator("#btn-add-mover").click();
  await expect(page.locator("#prop-name")).toBeFocused();
  const rows = page.locator("#prop-mover-waypoints tr");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator("button")).toBeDisabled();
  await page.locator("#btn-add-waypoint").click();
  await page.locator("#btn-add-waypoint").click();
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(2).locator("input").first()).toHaveValue("1200");
  await rows.nth(1).locator("input").nth(1).fill("10");
  await page.keyboard.press("Tab");
  // The edit keeps the keyboard in the row, on the next cell.
  await expect(rows.nth(1).locator("input").nth(2)).toBeFocused();
  const waypoints = () => page.evaluate(() => window.designHarness.mission().movers.at(-1)!.waypoints);
  expect((await waypoints())[1]!.latitudeRad).toBeCloseTo(10 * Math.PI / 180, 12);
  // A repeated time is refused.
  await rows.nth(1).locator("input").first().fill("1200");
  await page.keyboard.press("Tab");
  expect((await waypoints())[1]!.timeS).toBe(600);
  await rows.nth(1).locator("button").click();
  await expect(rows).toHaveCount(2);
  expect((await waypoints()).map(item => item.timeS)).toEqual([0, 1200]);
  await page.locator("#prop-mover-type").selectOption("ship");
  expect((await waypoints()).every(item => item.heightM === 0)).toBe(true);
});

test("satellite and target fields reject invalid edits without mutation and abort removes their handlers", async ({ page }) => {
  await page.locator("#prop-sma").fill("7100");
  await page.locator("#prop-epoch").fill("2024-01-02T03:04:05");
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => window.designHarness.mission().satellites[0]!.orbit.semiMajorAxisM)).toBe(7100000);
  expect(await page.evaluate(() => window.designHarness.mission().satellites[0]!.orbit.epochUnixS)).toBe(Date.parse("2024-01-02T03:04:05Z") / 1000);
  await page.locator("#prop-sma").fill("10");
  const before = await page.evaluate(() => window.designHarness.commits);
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => window.designHarness.commits)).toBe(before);
  await page.locator('.tree-item[data-id="station-1"]').click();
  await page.locator("#prop-lat").fill("91");
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => window.designHarness.commits)).toBe(before);
  await page.locator("#prop-lat").fill("45");
  await page.locator("#prop-lon").fill("-120");
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => window.designHarness.mission().stations[0]!.position.latitudeRad)).toBeCloseTo(Math.PI / 4, 12);
  await page.evaluate(() => window.designHarness.abort());
  await page.locator("#prop-lat").fill("0");
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => window.designHarness.mission().stations[0]!.position.latitudeRad)).toBeCloseTo(Math.PI / 4, 12);
});

test("Generate Walker replaces a constellation the file defines by a rule, and a ground target offers its satellite image", async ({ page }) => {
  page.on("dialog", dialog => dialog.accept());
  await page.goto("/?scenario=/scenarios/canal-watch-2-phasing.json");
  await expect(page).toHaveTitle(/Canal watch/);
  await page.locator('#object-tree .tree-item[data-type="constellation"]').first().click();
  await page.locator("#walker-t").fill("40");
  await page.locator("#walker-p").fill("10");
  await page.locator("#walker-f").fill("0");
  await page.locator("#btn-generate-walker").click();
  await expect(page.locator('#object-tree .tree-item[data-type="satellite"]')).toHaveCount(40);

  const target = page.locator('#object-tree .tree-item[data-type="target"]').first();
  await target.click({ button: "right" });
  await page.locator('#context-menu [data-action="station-image"]').click();
  await expect(page.locator("#imaging-modal")).toBeVisible();
});

test("an edit keeps the other rows of the tree, and choosing one keeps the focus on it", async ({ page }) => {
  const tree = page.locator("#object-tree"), rows = tree.locator('.tree-item[data-type="satellite"]');
  await rows.nth(1).click();
  await rows.evaluateAll(nodes => { for (const node of nodes) (node as HTMLElement & { kept?: boolean }).kept = true; });
  const count = await rows.count(), kept = () => rows.evaluateAll(nodes => nodes.map(node => (node as HTMLElement & { kept?: boolean }).kept === true));
  await page.locator("#prop-name").fill("Renamed <i>");
  await page.locator("#prop-name").press("Enter");
  await expect(rows.nth(1)).toContainText("Renamed <i>");
  await expect(rows.nth(1)).toHaveClass(/selected/);
  expect(await kept()).toEqual(Array(count).fill(true));
  // A satellite leaves from the middle: the others stay.
  await page.evaluate(() => window.designHarness.action("delete"));
  await expect(rows).toHaveCount(count - 1);
  await expect(tree).not.toContainText("Renamed");
  expect(await kept()).toEqual(Array(count - 1).fill(true));
  await rows.first().focus();
  await rows.first().press("Enter");
  await expect(rows.first()).toBeFocused();
  await expect(tree.locator(".tree-item.selected")).toHaveCount(1);
  await page.locator("#object-search").fill("zzzz");
  await expect(tree.locator(".tree-item")).toHaveCount(0);
  await page.locator("#object-search").fill("");
  await expect(rows).toHaveCount(count - 1);
});

test("a list of thousands is laid out as it is scrolled to, and works like a short one", async ({ page }) => {
  const tree = page.locator("#object-tree"), rows = tree.locator('.tree-item[data-type="satellite"]');
  await page.evaluate(() => {
    const mission = window.designHarness.mission(), group = mission.groups[0]!, one = mission.satellites.find(item => item.groupId === group.id)!;
    window.designHarness.commit({ ...mission, satellites: Array.from({ length: 1250 }, (_, k) => ({ ...one, id: `many-${k}`, name: `Many ${k}`, sensors: [] })) });
  });
  const group = tree.locator('.tree-item[data-type="constellation"]').first();
  await expect(rows).toHaveCount(0);
  await group.locator(".tree-expander").click();
  await expect(rows).toHaveCount(1250);
  const height = await rows.first().evaluate(node => node.getBoundingClientRect().height);
  expect(await tree.evaluate(node => node.scrollHeight)).toBeGreaterThan(1250 * height);
  expect(await tree.evaluate(node => node.scrollHeight)).toBeLessThan(1280 * height);
  await rows.nth(1249).scrollIntoViewIfNeeded();
  await rows.nth(1249).click();
  await expect(rows.nth(1249)).toHaveClass(/selected/);
  await expect(page.locator("#prop-name")).toHaveValue("Many 1249");
  // One leaves from the middle: the rest move up, in order.
  await rows.nth(642).click();
  await page.evaluate(() => window.designHarness.action("delete"));
  await expect(rows).toHaveCount(1249);
  expect(await rows.evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.id))).toEqual(Array.from({ length: 1250 }, (_, k) => `many-${k}`).filter(id => id !== "many-642"));
});
