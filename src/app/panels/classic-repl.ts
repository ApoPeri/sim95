import { executeReplCommand } from "../../core/scenario/commands.ts";
import { toCsv } from "../../core/export.ts";
import type { ClassicContext } from "../classic-context.ts";
import { download, element } from "../dom.ts";

export function initClassicRepl(context: ClassicContext): void {
  if (context.signal.aborted) return;
  const eventOptions = { signal: context.signal };
  const input = element<HTMLTextAreaElement>("repl-input");
  const output = element<HTMLTextAreaElement>("repl-output");
  const highlight = element<HTMLPreElement>("repl-highlight");
  const examples = element<HTMLDivElement>("repl-example-folders");
  let history: string[] = [];
  let historyIndex = -1;
  let lastResult: { headers?: readonly string[]; rows?: readonly (readonly (string | number | boolean | null)[])[] } | null = null;
  function print(message: string, append = false): void {
    output.value = append ? `${output.value}\n${message}`.trim() : message;
    output.scrollTop = output.scrollHeight;
  }
  function renderExamples(): void {
    const groups = [
      { label: "Inspection", items: ["summary()", "listSatellites()", "listTargets()", "listSensors()", 'getObject("satellite", "satellite-1")'] },
      { label: "Positions & distances", items: ['getSatellitePosition("satellite-1", "ECI")', 'distanceBetween({"type":"target","id":"station-1"}, {"type":"satellite","id":"satellite-1"})', 'network(1000000, "satellite-1", "station-1")'] },
      { label: "Help", items: ["help()"] },
    ];
    examples.replaceChildren(...groups.map(group => {
      const folder = document.createElement("details");
      folder.open = true;
      const summary = document.createElement("summary");
      summary.textContent = group.label;
      folder.append(summary);
      for (const command of group.items) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn";
        button.style.margin = "2px";
        button.style.fontSize = "10px";
        button.textContent = command;
        button.addEventListener("click", () => { input.value = command; run(); }, eventOptions);
        folder.append(button);
      }
      return folder;
    }));
  }
  function syncHighlight(): void {
    const value = input.value.replace(/[<>&]/g, char => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[char]!));
    highlight.innerHTML = value + "\n ";
  }
  function run(): void {
    const command = input.value.trim();
    if (!command) { print("Enter a command such as summary()"); return; }
    history.push(command);
    if (history.length > 50) history.shift();
    historyIndex = history.length;
    const result = executeReplCommand(command, context.getMission(), context.getTimeUnixS());
    if (result.type === "error") print(`${command}\nERROR: ${result.message}`);
    else if (result.type === "table" && result.headers && result.rows) {
      lastResult = { headers: result.headers, rows: result.rows };
      const rows = result.rows.map(row => row.map(cell => typeof cell === "boolean" ? Number(cell) : cell as string | number | null));
      print(`${command}\n${toCsv(result.headers, rows)}`, false);
    } else {
      lastResult = null;
      print(`${command}\n${JSON.stringify(result.value ?? result.message ?? result, null, 2)}`, false);
    }
    if (result.type !== "error" && result.title) context.report(`REPL: ${result.title}`);
  }
  function downloadLast(): void {
    if (!lastResult?.headers || !lastResult.rows) { context.report("Run a table-producing command before downloading CSV."); return; }
    const rows = lastResult.rows.map(row => row.map(cell => typeof cell === "boolean" ? Number(cell) : cell as string | number | null));
    download("repl-export.csv", toCsv(lastResult.headers, rows), "text/csv;charset=utf-8");
  }
  element("repl-run-btn").addEventListener("click", run, eventOptions);
  element("repl-clear-btn").addEventListener("click", () => { input.value = ""; syncHighlight(); print("Ready."); lastResult = null; }, eventOptions);
  element("repl-close-btn").addEventListener("click", () => document.getElementById("repl-drawer")?.classList.remove("open"), eventOptions);
  input.addEventListener("input", syncHighlight, eventOptions);
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" && event.ctrlKey) { event.preventDefault(); run(); }
    if (event.key === "ArrowUp" && history.length > 0) {
      event.preventDefault();
      historyIndex = Math.max(0, historyIndex - 1);
      input.value = history[historyIndex] ?? "";
      syncHighlight();
    }
    if (event.key === "ArrowDown" && history.length > 0) {
      event.preventDefault();
      historyIndex = Math.min(history.length, historyIndex + 1);
      input.value = historyIndex === history.length ? "" : history[historyIndex] ?? "";
      syncHighlight();
    }
  }, eventOptions);
  const toggleRepl = (): void => { document.getElementById("repl-drawer")?.classList.toggle("open"); };
  context.registerAction("toggle-repl", toggleRepl);
  document.getElementById("btn-toggle-repl")?.addEventListener("click", toggleRepl, eventOptions);
  context.registerAction("repl-download", downloadLast);
  renderExamples();
  syncHighlight();
  print("Ready. Type a command and press Ctrl+Enter or click Run.");
}
