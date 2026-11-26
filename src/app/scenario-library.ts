// Built-in scenarios for the Scenarios menu: every standard scenario file in examples/.
// Adding a scenario is adding a JSON file there; its menu label is the scenario's own name.
// The list comes from vite.config.ts, which leaves private study files out of builds.
import files from "virtual:scenario-library";

export interface LibraryScenario {
  /** File name without directory, e.g. "leo-imaging-passes.json". */
  readonly file: string;
  readonly name: string;
  readonly text: string;
}

export const SCENARIO_LIBRARY: readonly LibraryScenario[] = Object.entries(files)
  .map(([file, text]) => {
    let name = file.replace(/\.json$/, "");
    try { name = String((JSON.parse(text) as { name?: unknown }).name ?? name); } catch { /* listed by file name; opening it reports the error */ }
    return { file, name, text };
  })
  .sort((a, b) => a.name.localeCompare(b.name));
