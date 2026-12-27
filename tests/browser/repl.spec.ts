import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { expect, test } from "@playwright/test";

test("the REPL runs, recalls and completes commands, and shows tables", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".orbit-canvas")).toBeVisible();
  await expect(page.locator("#btn-contact-analysis")).toHaveCount(0);
  await expect(page.locator("#btn-focus")).toBeHidden();
  await page.locator("#btn-toggle-repl").click();
  const line = page.locator("#repl-input"), log = page.locator("#repl-output");
  await expect(line).toBeFocused();
  await line.fill("listSat");
  await line.press("Tab");
  await expect(line).toHaveValue("listSatellites(");
  await line.pressSequentially(")");
  await line.press("Enter");
  await expect(log.locator("tbody tr").first()).toContainText("Sat-1");
  await expect(line).toHaveValue("");
  await expect(page.locator("#repl-csv-btn")).toBeEnabled();
  await line.fill("getObject(\"satellite\", \"nope\")");
  await line.press("Enter");
  await expect(log.locator(".repl-error")).toHaveText("Unknown satellite: nope");
  await line.press("ArrowUp");
  await line.press("ArrowUp");
  await expect(line).toHaveValue("listSatellites()");
  await page.locator("#repl-clear-btn").click();
  await expect(log).toBeEmpty();
  await page.locator("#repl-examples .btn", { hasText: "summary()" }).click();
  await expect(log).toContainText("\"satellites\"");
  await page.locator("#repl-close-btn").click();
  await expect(line).toBeHidden();
});

test("an AI tool reads the open scenario, and changes it only when allowed", async ({ page, baseURL }) => {
  const child = spawn(process.execPath, ["web/public/sim95-connector.mjs", baseURL!], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map<number, (message: any) => void>();
  createInterface({ input: child.stdout }).on("line", text => { const message = JSON.parse(text); waiting.get(message.id)?.(message.result); });
  let last = 0;
  const ask = (method: string, params: unknown): Promise<any> => { const id = ++last; child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); return new Promise(resolve => waiting.set(id, resolve)); };
  const call = async (name: string, args = {}): Promise<{ text: string; isError: boolean }> => { const result = await ask("tools/call", { name, arguments: args }); return { text: result.content[0].text, isError: result.isError }; };
  try {
    await ask("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "test-tool" } });
    await page.goto("/");
    await expect(page.locator(".orbit-canvas")).toBeVisible();
    await page.locator('[data-menu="help"]').click();
    await page.locator('[data-action="connect-assistant"]').click();
    await expect(page.locator("#repl-command")).toContainText(`claude mcp add --scope user sim95 -- node "$HOME/Downloads/sim95-connector.mjs" ${baseURL}`);
    await page.locator("#repl-tools .btn", { hasText: "Cursor" }).click();
    await expect(page.locator("#repl-add")).toHaveAttribute("href", /^cursor:/);
    await page.locator("#repl-link-btn").click();
    await expect(page.locator("#repl-link-state")).toHaveText("Connected: test-tool");

    const listed = JSON.parse((await call("sim95_command", { command: "listSatellites()" })).text);
    expect(listed.headers[1]).toBe("name");
    await expect(page.locator("#repl-output .repl-who").last()).toHaveText("test-tool");

    const scenario = JSON.parse((await call("sim95_get_scenario")).text), count = scenario.satellites.length;
    expect(count).toBe(listed.rows.length);
    scenario.satellites[0].name = "Renamed by tool";
    expect(await call("sim95_set_scenario", { scenario })).toMatchObject({ isError: true, text: expect.stringContaining("Allow changes") });
    await page.locator("#repl-allow").check();
    expect(await call("sim95_set_scenario", { scenario })).toEqual({ isError: false, text: "The scenario was replaced." });
    expect((await call("sim95_command", { command: "listSatellites()" })).text).toContain("Renamed by tool");
    expect((await call("sim95_set_scenario", { scenario: { version: 1 } })).isError).toBe(true);
    await page.locator("#repl-close-btn").click();
    await page.locator('[data-menu="edit"]').click();
    await page.locator('[data-action="undo"]').click();
    expect((await call("sim95_command", { command: "listSatellites()" })).text).not.toContain("Renamed by tool");

    // Reconnects after a reload, but does not keep the permission to change things.
    await page.reload();
    await expect(page.locator("#repl-link-state")).toHaveText("Connected: test-tool");
    await expect(page.locator("#repl-allow")).not.toBeChecked();
    child.kill();
    await expect(page.locator("#repl-link-state")).toHaveText("Waiting for your tool…");
  } finally { child.kill(); }
});
