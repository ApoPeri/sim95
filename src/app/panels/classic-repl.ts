// The command window: commands about the open scenario and their results, one after another, from the user and,
// once connected (assistant-link.ts), from an AI coding tool on the same computer.
import { executeReplCommand, replCommandList, type ReplResult } from "../../core/scenario/commands.ts";
import { toCsv } from "../../core/export.ts";
import { AssistantLink, assistantTools, type Answer, type Work } from "../assistant-link.ts";
import type { ClassicContext } from "../classic-context.ts";
import { download, element, errorText, input, text } from "../dom.ts";

type Cell = string | number | boolean | null;
interface Table { readonly headers: readonly string[]; readonly rows: readonly (readonly Cell[])[] }
/** The scenario as its file has it, and what puts another in its place. */
export interface ScenarioText { readonly get: () => string; readonly set: (text: string) => Promise<void> }

const MOST_ENTRIES = 200, MOST_ROWS = 300, MOST_SHOWN = 20_000;
/** Longest answer an AI tool gets, characters: more would only fill its memory. */
const MOST_ANSWER = 100_000;
const CONNECT_KEY = "sim95.assistant";
const TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b)|([A-Za-z_]\w*)(?=\s*\()/gi;

/** Text with its strings, numbers and names in their colours. */
function coloured(source: string): DocumentFragment {
  const out = document.createDocumentFragment();
  let from = 0;
  for (const match of source.matchAll(TOKEN)) {
    const [all, quoted, colon, word, number, name] = match, piece = document.createElement("span");
    piece.className = quoted ? colon ? "repl-key" : "repl-string" : word ? "repl-word" : number ? "repl-number" : name ? "repl-name" : "";
    piece.textContent = quoted ?? all;
    out.append(source.slice(from, match.index), piece, colon ?? "");
    from = match.index + all.length;
  }
  out.append(source.slice(from));
  return out;
}
function tableNode({ headers, rows }: Table): HTMLElement {
  const table = document.createElement("table"), head = table.createTHead().insertRow(), body = table.createTBody();
  for (const header of headers) { const cell = document.createElement("th"); cell.textContent = header; head.append(cell); }
  for (const row of rows.slice(0, MOST_ROWS)) {
    const line = body.insertRow();
    for (const value of row) {
      const cell = line.insertCell();
      cell.textContent = typeof value === "number" ? String(Math.round(value * 1e6) / 1e6) : String(value ?? "");
      if (typeof value === "number") cell.className = "repl-number";
    }
  }
  return table;
}
const clipped = (value: string, most: number, rest: string): string => value.length > most ? `${value.slice(0, most)}\n… ${(value.length - most).toLocaleString("en")} more characters${rest}` : value;

export function initClassicRepl(context: ClassicContext, scenario: ScenarioText): void {
  if (context.signal.aborted) return;
  const eventOptions = { signal: context.signal }, drawer = element("repl-drawer"), log = element("repl-output"), line = element<HTMLTextAreaElement>("repl-input"), panel = element("repl-connect");
  const history: string[] = [];
  let at = 0, last: Table | null = null;

  /** Adds a command and what came of it. */
  const show = (command: string, who: string | null, ...result: (Node | string)[]): void => {
    const entry = document.createElement("div"), asked = document.createElement("div"), body = document.createElement("div");
    entry.className = "repl-entry"; asked.className = "repl-asked"; body.className = "repl-result";
    if (who) { const name = document.createElement("span"); name.className = "repl-who"; name.textContent = who; asked.append(name); }
    asked.append(coloured(command));
    body.append(...result);
    entry.append(asked, body);
    log.append(entry);
    while (log.childElementCount > MOST_ENTRIES) log.firstElementChild!.remove();
    log.scrollTop = log.scrollHeight;
  };
  const failure = (message: string): HTMLElement => { const node = document.createElement("span"); node.className = "repl-error"; node.textContent = message; return node; };

  const perform = (command: string, who: string | null): ReplResult => {
    const result = executeReplCommand(command, context.getMission(), context.getTimeUnixS());
    if (result.type === "error") show(command, who, failure(result.message ?? result.title));
    else if (result.type === "table" && result.headers && result.rows) {
      const table = { headers: result.headers, rows: result.rows };
      last = table;
      input("repl-csv-btn").disabled = false;
      show(command, who, tableNode(table), table.rows.length > MOST_ROWS ? `… ${(table.rows.length - MOST_ROWS).toLocaleString("en")} more rows in the CSV` : table.rows.length === 0 ? "None." : "");
    } else show(command, who, coloured(clipped(JSON.stringify(result.value ?? result.message ?? result, null, 2), MOST_SHOWN, "")));
    return result;
  };

  const fit = (): void => { line.style.height = "auto"; line.style.height = `${Math.min(120, line.scrollHeight)}px`; };
  const write = (command: string): void => { line.value = command; fit(); line.focus(); line.setSelectionRange(command.length, command.length); };
  const run = (command = line.value.trim()): void => {
    if (!command) return;
    if (history.at(-1) !== command) history.push(command);
    if (history.length > 50) history.shift();
    at = history.length;
    perform(command, null);
    write("");
  };

  /** Finishes a command's name, or an id between quotes. */
  const complete = (): boolean => {
    const end = line.selectionStart, before = line.value.slice(0, end), quoted = /"([^"]*)$/.exec(before), start = quoted?.[1] ?? /(?:^|[^\w"])([A-Za-z]\w*)$/.exec(before)?.[1];
    if (!start) return false;
    const { satellites, stations, movers = [] } = context.getMission();
    const names = quoted ? [...satellites, ...stations, ...movers].map(asset => asset.id) : [...replCommandList()], found = names.filter(name => name.toLowerCase().startsWith(start.toLowerCase()));
    if (found.length === 0) return false;
    let shared = found[0]!;
    for (const name of found) while (!name.toLowerCase().startsWith(shared.toLowerCase())) shared = shared.slice(0, -1);
    const added = found.length === 1 ? quoted ? `${shared}"` : `${shared}(` : shared;
    if (found.length > 1 && shared.length === start.length) show(before, null, found.slice(0, 40).join("  "));
    line.setRangeText(added, end - start.length, end, "end");
    fit();
    return true;
  };

  /** Commands to begin with, about what the scenario has. */
  const offer = (): void => {
    const { satellites, stations } = context.getMission(), [satellite] = satellites, [station] = stations;
    const items = ["help()", "summary()", ...(satellite ? ["listSatellites()", `getObject("satellite", ${JSON.stringify(satellite.id)})`, `getSatellitePosition(${JSON.stringify(satellite.id)}, "ECEF")`] : []), ...(station ? ["listTargets()"] : []),
      ...(satellite && station ? [`distanceBetween(${JSON.stringify(`target:${station.id}`)}, ${JSON.stringify(`satellite:${satellite.id}`)})`] : [])];
    element("repl-examples").replaceChildren(...items.map(command => {
      const button = document.createElement("button");
      button.type = "button"; button.className = "btn"; button.title = command; button.textContent = command.replace(/\(.+\)$/, "(…)");
      button.addEventListener("click", () => run(command));
      return button;
    }));
  };

  // An AI tool's side.
  const work = async ({ tool, args }: Work, who: string): Promise<Answer> => {
    if (tool === "sim95_command") {
      const command = String(args.command ?? "").trim(), result = perform(command, who);
      if (result.type === "error") return { error: result.message ?? result.title };
      return { text: clipped(JSON.stringify(result.type === "table" ? { headers: result.headers, rows: result.rows } : result.value), MOST_ANSWER, " left out") };
    }
    if (tool === "sim95_get_scenario") {
      const part = typeof args.part === "string" && args.part ? args.part : null, whole = scenario.get();
      let found = whole;
      if (part) {
        const parts = JSON.parse(whole) as Record<string, unknown>;
        if (!Object.hasOwn(parts, part)) { show(`read ${part}`, who, failure("No such part")); return { error: `No such part. There are: ${Object.keys(parts).join(", ")}` }; }
        found = JSON.stringify(parts[part]);
      }
      show(part ? `read ${part}` : "read scenario", who, `${found.length.toLocaleString("en")} characters`);
      return { text: clipped(found, MOST_ANSWER, " left out; ask for a part, or use getObject") };
    }
    if (tool === "sim95_set_scenario") {
      try {
        if (!input("repl-allow").checked) throw new Error("Changes are not allowed. Ask the user to tick \"Allow changes\" in SpaceSim95's REPL.");
        await scenario.set(JSON.stringify(args.scenario));
      } catch (error) { show("change scenario", who, failure(errorText(error))); return { error: errorText(error) }; }
      show("change scenario", who, "Done. Edit > Undo takes it back.");
      return { text: "The scenario was replaced." };
    }
    return { error: `Unknown tool: ${tool}` };
  };
  const link = new AssistantLink(work, () => showLink()), connect = element("repl-link-btn");
  const showLink = (): void => {
    const names = link.names, state = names.length > 0 ? "connected" : link.running ? "waiting" : "off";
    connect.textContent = link.running ? "Disconnect" : "Connect";
    element("repl-link").dataset.state = element("repl-connect-btn").dataset.state = state;
    text("repl-link-state", names.length > 0 ? `Connected: ${names.join(", ")}` : link.running ? link.blocked ? "Blocked: allow local network access in this site's browser settings" : "Waiting for your tool…" : "Not connected");
  };
  const keep = (on: boolean): void => { try { if (on) localStorage.setItem(CONNECT_KEY, "1"); else localStorage.removeItem(CONNECT_KEY); } catch { /* this session only */ } };
  connect.addEventListener("click", () => { if (link.running) link.stop(); else link.start(); keep(link.running); }, eventOptions);
  context.signal.addEventListener("abort", () => link.stop(), { once: true });

  const tools = assistantTools(location.origin), choice = element("repl-tools");
  const choose = (id: string): void => {
    const { name, command, link: opens, where } = tools.find(tool => tool.id === id)!, copy = element("repl-copy-btn"), add = element<HTMLAnchorElement>("repl-add");
    for (const button of choice.children) button.setAttribute("aria-pressed", String((button as HTMLElement).dataset.tool === id));
    text("repl-where", where ?? (opens ? "" : "Run in a terminal:"));
    element("repl-where").hidden = Boolean(opens);
    text("repl-command", command ?? "");
    element("repl-command").hidden = copy.hidden = !command;
    copy.textContent = "Copy";
    add.hidden = !opens;
    if (opens) { add.href = opens; add.textContent = `Add to ${name}`; }
  };
  choice.replaceChildren(...tools.map(({ id, name }) => {
    const button = document.createElement("button");
    button.type = "button"; button.className = "btn"; button.dataset.tool = id; button.textContent = name;
    button.addEventListener("click", () => choose(id));
    return button;
  }));
  choose(tools[0]!.id);
  element("repl-copy-btn").addEventListener("click", () => {
    const command = element("repl-command");
    navigator.clipboard.writeText(command.textContent ?? "").then(() => text("repl-copy-btn", "Copied"), () => {
      // Not allowed: left selected, to be copied by hand.
      getSelection()?.selectAllChildren(command);
    });
  }, eventOptions);

  const open = (on: boolean): void => {
    drawer.classList.toggle("open", on);
    drawer.inert = !on;
    element("btn-toggle-repl").setAttribute("aria-pressed", String(on));
    if (on) { fit(); if (panel.hidden) line.focus(); }
  };
  const showPanel = (on: boolean): void => { panel.hidden = !on; element("repl-connect-btn").setAttribute("aria-expanded", String(on)); };
  element("repl-connect-btn").addEventListener("click", () => showPanel(panel.hidden), eventOptions);
  element("repl-close-btn").addEventListener("click", () => open(false), eventOptions);
  element("repl-clear-btn").addEventListener("click", () => { log.replaceChildren(); line.focus(); }, eventOptions);
  element("repl-csv-btn").addEventListener("click", () => {
    if (last) download("repl-export.csv", toCsv(last.headers, last.rows.map(row => row.map(cell => typeof cell === "boolean" ? Number(cell) : cell))), "text/csv;charset=utf-8");
  }, eventOptions);
  line.addEventListener("input", fit, eventOptions);
  line.addEventListener("keydown", event => {
    const step = (by: number): void => { at = Math.max(0, Math.min(history.length, at + by)); write(history[at] ?? ""); };
    if (event.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); run(); }
    else if (event.key === "ArrowUp" && !line.value.includes("\n") && history.length > 0) { event.preventDefault(); step(-1); }
    else if (event.key === "ArrowDown" && !line.value.includes("\n") && history.length > 0) { event.preventDefault(); step(1); }
    else if (event.key === "Tab" && !event.shiftKey && complete()) event.preventDefault();
  }, eventOptions);
  // A click on the results goes to the command line, unless it picks out text.
  log.addEventListener("click", () => { if (getSelection()?.isCollapsed) line.focus({ preventScroll: true }); }, eventOptions);
  const toggle = (): void => open(!drawer.classList.contains("open"));
  context.registerAction("toggle-repl", toggle);
  context.registerAction("connect-assistant", () => { showPanel(true); open(true); });
  element("btn-toggle-repl").addEventListener("click", toggle, eventOptions);
  context.subscribe(event => { if (event === "mission") offer(); });
  offer();
  open(false);
  showLink();
  try { if (localStorage.getItem(CONNECT_KEY)) link.start(); } catch { /* not remembered */ }
}
