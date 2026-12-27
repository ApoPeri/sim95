// Built-in scenarios for the Scenarios menu: every standard scenario file in examples/.
// Adding a scenario is adding a JSON file there; its menu label is the scenario's own name.
// The list comes from vite.config.ts, which leaves private study files out of builds. The files
// themselves are fetched when opened: together they are larger than the app.
import names from "virtual:scenario-library";

export interface LibraryScenario {
  /** File name without directory, e.g. "leo-imaging-passes.json". */
  readonly file: string;
  readonly name: string;
}

export const SCENARIO_LIBRARY: readonly LibraryScenario[] = Object.entries(names)
  .map(([file, name]) => ({ file, name }))
  .sort((a, b) => a.name.localeCompare(b.name));

export async function scenarioText(file: string): Promise<string> {
  const response = await fetch(new URL(`scenarios/${file}`, document.baseURI));
  if (!response.ok) throw new Error(`${file} answered ${response.status}`);
  return response.text();
}
