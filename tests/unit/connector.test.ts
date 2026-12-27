import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { request } from "node:http";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assistantTools, CONNECTOR_PORTS } from "../../src/app/assistant-link.ts";

const file = fileURLToPath(new URL("../../web/public/sim95-connector.mjs", import.meta.url)), SITE = "https://sim.example";

/** Asks a port as a page of `origin` would. */
function page(port: number, path: string, { origin = SITE, host = `127.0.0.1:${port}`, body }: { origin?: string | null; host?: string; body?: unknown } = {}): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const asked = request({ host: "127.0.0.1", port, path, method: body === undefined ? "GET" : "POST", headers: { host, ...(origin === null ? {} : { origin }) } }, response => {
      let text = "";
      response.on("data", part => { text += part; }).on("end", () => resolve({ status: response.statusCode!, json: text ? JSON.parse(text) : null }));
    });
    asked.on("error", reject);
    asked.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
class Tool {
  readonly child: ChildProcess = spawn(process.execPath, [file, `${SITE}/sim95/`], { stdio: ["pipe", "pipe", "inherit"] });
  private readonly waiting = new Map<number, (message: any) => void>();
  private last = 0;
  constructor() { createInterface({ input: this.child.stdout! }).on("line", line => { const message = JSON.parse(line); this.waiting.get(message.id)?.(message); }); }
  ask(method: string, params?: unknown): Promise<any> {
    const id = ++this.last;
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise(resolve => this.waiting.set(id, resolve));
  }
  async port(name: string): Promise<number> {
    await this.ask("initialize", { protocolVersion: "2025-06-18", clientInfo: { name } });
    for (let tries = 0; tries < 40; tries++) {
      for (const port of CONNECTOR_PORTS) if ((await page(port, "/hello").catch(() => null))?.json?.client === name) return port;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("The connector does not listen");
  }
}

test("the connector passes a tool's request to the page and the answer back, for its own site only", async () => {
  const tool = new Tool(), other = new Tool();
  try {
    const port = await tool.port("unit-one"), second = await other.port("unit-two");
    assert.notEqual(port, second); // Two tools at once do not collide.
    const { result: { tools } } = await tool.ask("tools/list");
    assert.deepEqual(tools.map((item: { name: string }) => item.name), ["sim95_command", "sim95_get_scenario", "sim95_set_scenario"]);

    const called = tool.ask("tools/call", { name: "sim95_command", arguments: { command: "summary()" } });
    const { json: work } = await page(port, "/work");
    assert.deepEqual({ tool: work.tool, args: work.args }, { tool: "sim95_command", args: { command: "summary()" } });
    await page(port, "/answer", { body: { id: work.id, text: "é 3" } });
    assert.deepEqual((await called).result, { content: [{ type: "text", text: "é 3" }], isError: false });

    // A page that waits first, and a failure.
    const waits = page(port, "/work");
    const failed = tool.ask("tools/call", { name: "sim95_get_scenario" });
    await page(port, "/answer", { body: { id: (await waits).json.id, error: "No such part" } });
    assert.deepEqual((await failed).result, { content: [{ type: "text", text: "No such part" }], isError: true });

    for (const wrong of [{ origin: "https://evil.example" }, { origin: null }, { origin: "null" }, { host: `evil.example:${port}` }]) assert.equal((await page(port, "/work", wrong)).status, 403);
    assert.equal((await tool.ask("tools/call", { name: "rm" })).error.code, -32602);
    assert.equal((await tool.ask("resources/list")).error.code, -32601);
    // With no page there, the tool learns what to do.
    assert.match((await tool.ask("tools/call", { name: "sim95_command", arguments: {} })).result.content[0].text, /No SpaceSim95 page is connected.*https:\/\/sim\.example/);
    // It ends with the tool.
    const ended = new Promise(resolve => tool.child.on("exit", resolve));
    tool.child.stdin!.end();
    assert.equal(await ended, 0);
  } finally { tool.child.kill(); other.child.kill(); }
});

test("each tool is given the connector and this site's address", () => {
  const tools = Object.fromEntries(assistantTools(SITE).map(tool => [tool.id, tool]));
  assert.equal(tools.claude!.command, `claude mcp add --scope user sim95 -- node "$HOME/Downloads/sim95-connector.mjs" ${SITE}`);
  assert.equal(tools.codex!.command, `codex mcp add sim95 -- node "$HOME/Downloads/sim95-connector.mjs" ${SITE}`);
  const config = { command: "node", args: ["${userHome}/Downloads/sim95-connector.mjs", SITE] };
  assert.deepEqual(JSON.parse(atob(new URL(tools.cursor!.link!).searchParams.get("config")!)), config);
  assert.deepEqual(JSON.parse(decodeURIComponent(tools.vscode!.link!.split("?")[1]!)), { name: "sim95", ...config });
  assert.equal(JSON.parse(tools.other!.command!).mcpServers.sim95.args[1], SITE);
});
