#!/usr/bin/env node
// Lets an AI coding tool (Claude Code, Cursor, VS Code, Codex...) use the SpaceSim95 page open in your browser.
//
//   node sim95-connector.mjs https://address.of.the.simulator
//
// The tool starts this file and talks to it over standard input and output (Model Context Protocol). The page asks
// it for work at 127.0.0.1. It listens on this computer only, answers only pages of the address given, reads and
// writes no files, and sends nothing anywhere else. The page decides what it does: it changes a scenario only while
// "Allow changes" is ticked there.
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const PORTS = [47895, 47896, 47897, 47898, 47899]; // One for each tool that runs at the same time; the page asks them all.
const POLL_MS = 20_000, ANSWER_MS = 120_000, PAGE_MS = 5000, MOST_BYTES = 32 * 1024 * 1024;

let site;
try { site = new URL(process.argv[2]).origin; } catch { site = "null"; }
if (site === "null") {
  console.error("Usage: node sim95-connector.mjs https://address.of.the.simulator");
  process.exit(1);
}

const TOOLS = [
  {
    name: "sim95_command",
    description: "Runs one read-only command on the scenario open in SpaceSim95, at the time its clock shows, and returns the result as JSON. "
      + "Commands look like name(arg1, arg2) with JSON arguments. Start with help() and summary(). Others: listSatellites(), listTargets(), listSensors(), "
      + "getObject(\"satellite\", id), getSatellitePosition(id, \"ECI\" or \"ECEF\"), distanceBetween({\"type\":\"target\",\"id\":id}, {\"type\":\"satellite\",\"id\":id}), "
      + "network(maxRangeM, fromId, toId), coverage(hours, gridDeg). Lengths are in metres, angles in radians unless a name says otherwise.",
    inputSchema: { type: "object", properties: { command: { type: "string", description: "For example: listSatellites()" } }, required: ["command"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "sim95_get_scenario",
    description: "Returns the scenario open in SpaceSim95 as JSON, or one of its top-level parts. Ask for a part if the whole is too long.",
    inputSchema: { type: "object", properties: { part: { type: "string", description: "For example: satellites, stations, groups, study" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "sim95_set_scenario",
    description: "Replaces the scenario open in SpaceSim95. Get it with sim95_get_scenario first, change it, and send all of it back. It is checked before it is used, "
      + "and the user can undo it. Works only while the user has ticked \"Allow changes\" in SpaceSim95.",
    inputSchema: { type: "object", properties: { scenario: { type: "object", description: "The whole scenario" } }, required: ["scenario"] },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

let client = "AI assistant", lastJob = 0;
/** Work no page has taken yet, pages waiting for work, and work a page has taken. */
const queue = [], pages = [], answers = new Map();

function hand() {
  while (queue.length > 0 && pages.length > 0) {
    const page = pages.pop(), job = queue.shift();
    job.taken = true;
    page.send(200, { id: job.id, tool: job.tool, args: job.args });
  }
}

/** Has the page do something. */
function ask(tool, args) {
  return new Promise(resolve => {
    const job = { id: ++lastJob, tool, args, taken: false };
    const end = result => { clearTimeout(early); clearTimeout(late); answers.delete(job.id); const at = queue.indexOf(job); if (at >= 0) queue.splice(at, 1); resolve(result); };
    const early = setTimeout(() => { if (!job.taken) end({ error: `No SpaceSim95 page is connected. Ask the user to open ${site}, then Help > Connect an AI Assistant, and press Connect.` }); }, PAGE_MS);
    const late = setTimeout(() => end({ error: "SpaceSim95 did not answer in time." }), ANSWER_MS);
    answers.set(job.id, end);
    queue.push(job);
    hand();
  });
}

const server = createServer((request, response) => {
  const send = (code, body) => {
    if (response.writableEnded) return;
    response.writeHead(code, { "Access-Control-Allow-Origin": site, "Vary": "Origin", "Cache-Control": "no-store", "Content-Type": "application/json" });
    response.end(body === undefined ? "" : JSON.stringify(body));
  };
  // A browser always says which site a page is of, and a page cannot change it. The host is checked against names that are made to lead here.
  if (request.headers.origin !== site || request.headers.host !== `127.0.0.1:${server.address().port}`) { response.writeHead(403); response.end(); return; }
  if (request.method === "GET" && request.url === "/hello") send(200, { client });
  else if (request.method === "GET" && request.url === "/work") {
    const page = { send }, leave = () => { clearTimeout(timer); const at = pages.indexOf(page); if (at >= 0) pages.splice(at, 1); };
    const timer = setTimeout(() => { leave(); send(200, {}); }, POLL_MS);
    response.on("close", leave);
    pages.push(page);
    hand();
  } else if (request.method === "POST" && request.url === "/answer") {
    const parts = [];
    let bytes = 0;
    request.on("data", part => { bytes += part.length; if (bytes > MOST_BYTES) request.destroy(); else parts.push(part); });
    request.on("end", () => {
      try { const { id, ...result } = JSON.parse(Buffer.concat(parts).toString("utf8")); answers.get(id)?.(result); send(200, {}); } catch { send(400, {}); }
    });
  } else send(404, {});
});
let port = 0;
server.on("error", error => {
  if (error.code === "EADDRINUSE" && ++port < PORTS.length) server.listen(PORTS[port], "127.0.0.1");
  else console.error(`SpaceSim95 connector: ${error.message}`);
});
server.listen(PORTS[port], "127.0.0.1");

const write = message => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

async function answer({ method, params }) {
  if (method === "initialize") {
    client = String(params?.clientInfo?.title ?? params?.clientInfo?.name ?? client).slice(0, 60);
    return { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "sim95", title: "SpaceSim95", version: "1.0.0" } };
  }
  if (method === "ping") return {};
  if (method === "tools/list") return { tools: TOOLS };
  if (method === "tools/call") {
    if (!TOOLS.some(tool => tool.name === params?.name)) throw Object.assign(new Error(`Unknown tool: ${params?.name}`), { code: -32602 });
    const { text, error } = await ask(params.name, params.arguments ?? {});
    return { content: [{ type: "text", text: String(error ?? text ?? "") }], isError: error !== undefined };
  }
  throw Object.assign(new Error(`Unknown method: ${method}`), { code: -32601 });
}

const lines = createInterface({ input: process.stdin });
lines.on("line", async line => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { write({ id: null, error: { code: -32700, message: "Not JSON" } }); return; }
  if (message.id === undefined || message.method === undefined) return; // A notification, or an answer to nothing.
  try { write({ id: message.id, result: await answer(message) }); } catch (error) { write({ id: message.id, error: { code: error.code ?? -32603, message: error.message } }); }
});
lines.on("close", () => process.exit(0));
