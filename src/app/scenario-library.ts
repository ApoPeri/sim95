// Built-in scenarios for the Scenarios menu: every standard scenario file in examples/.
// Adding a scenario is adding a JSON file there; its menu label is the scenario's own name.
const files = import.meta.glob<string>("../../examples/*.json", { query: "?raw", import: "default", eager: true });

export interface LibraryScenario {
  /** File name without directory, e.g. "leo-imaging-passes.json". */
  readonly file: string;
  readonly name: string;
  readonly text: string;
}

export const SCENARIO_LIBRARY: readonly LibraryScenario[] = Object.entries(files)
  .map(([path, text]) => {
    const file = path.slice(path.lastIndexOf("/") + 1);
    let name = file.replace(/\.json$/, "");
    try { name = String((JSON.parse(text) as { name?: unknown }).name ?? name); } catch { /* listed by file name; opening it reports the error */ }
    return { file, name, text };
  })
  .sort((a, b) => a.name.localeCompare(b.name));
