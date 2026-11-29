// Embedded mode: the 3D view and a compact clock bar, controlled by the host page through
// postMessage. Turned on by ?embed=1; see docs/embedding.md.
import type { Mission } from "../../core/types.ts";
import { parameterChoices, parameterValue, resolveStudyCases, type StudyParameter, type StudyView } from "../../core/study/study.ts";
import { readEmbedCommand, type EmbedOptions } from "./embed-options.ts";
import type { CinematicState } from "../panels/classic-cinematic.ts";

export interface EmbedHost {
  mission(): Mission;
  timeOffsetS(): number;
  playing(): boolean;
  play(): void;
  pause(): void;
  seek(offsetS: number): void;
  setRate(rate: number): void;
  selectCase(caseId: string | null): void;
  /** Parameter values the reader set (id → value); the others come from the case or base. */
  parameterValues(): Readonly<Record<string, unknown>>;
  /** Sets a study parameter; null goes back to the value the case or base gives it. */
  setParameter(id: string, value: unknown): void;
  applyView(view: StudyView): void;
  subscribe(listener: () => void): () => void;
  /** The cinematic playing, if any; while one plays, play and pause act on it. */
  cinematic(): CinematicState | null;
  /** Fetches (a URL, resolved against the frame) or takes a script, and plays it. */
  playCinematic(source: { readonly url: string } | { readonly script: unknown }): Promise<void>;
  stopCinematic(): void;
}

/** A study parameter as the host page sees it: its definition, current value, and whether the reader set it. */
export function embedParameters(mission: Mission, set: Readonly<Record<string, unknown>>): Record<string, unknown>[] {
  return (mission.parameters ?? []).map(parameter => ({
    id: parameter.id, label: parameter.label,
    ...(parameter.unit !== undefined ? { unit: parameter.unit } : {}),
    ...(parameter.description !== undefined ? { description: parameter.description } : {}),
    ...(parameter.values ? { values: parameter.values } : { min: parameter.min, max: parameter.max, ...(parameter.step !== undefined ? { step: parameter.step } : {}) }),
    value: parameterValue(mission, parameter),
    set: Object.prototype.hasOwnProperty.call(set, parameter.id),
  }));
}

/** What the frame tells its host page: sent as `{ sim95: "ready" | "state" | "error", ... }`. */
export function embedState(host: EmbedHost): Record<string, unknown> {
  const mission = host.mission();
  return {
    name: mission.name,
    epochUnixS: mission.epochUnixS,
    t: Math.round(host.timeOffsetS() * 1000) / 1000,
    playing: host.playing(),
    activeCase: mission.activeCase ?? null,
    cases: resolveStudyCases(mission.cases, mission.parameters).map(item => ({ id: item.id, name: item.name })),
    parameters: embedParameters(mission, host.parameterValues()),
    events: mission.events ?? [],
    cinematic: host.cinematic(),
  };
}

function button(label: string, title: string): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.className = "btn embed-btn";
  node.textContent = label;
  node.title = title;
  return node;
}

/** Turns the page into the embedded layout. Call before the scenario opens. */
export function enterEmbedLayout(options: EmbedOptions): void {
  document.body.classList.add("embed");
  document.body.classList.toggle("embed-no-controls", !options.showControls);
}

/** Shows a load failure over the view, for an embed whose scenario could not open. */
export function showEmbedError(message: string): void {
  const node = document.createElement("div");
  node.className = "embed-error";
  node.setAttribute("role", "alert");
  node.textContent = message;
  document.getElementById("viewport-pane")?.append(node);
}

export function initEmbed(host: EmbedHost, options: EmbedOptions, signal: AbortSignal): void {
  const viewport = document.getElementById("viewport-pane")!;
  const controls = viewport.querySelector<HTMLElement>(".time-controls")!;

  const title = document.createElement("div");
  title.className = "embed-title";
  title.hidden = !options.showTitle;
  viewport.append(title);

  const playButton = button("▶", "Play");
  playButton.id = "embed-play";
  playButton.addEventListener("click", () => { if (host.playing()) host.pause(); else host.play(); syncPlay(); post("state"); }, { signal });
  controls.prepend(playButton);

  const caseSelect = document.createElement("select");
  caseSelect.id = "embed-case";
  caseSelect.title = "Study case";
  caseSelect.addEventListener("change", () => {
    try { host.selectCase(caseSelect.value === "" ? null : caseSelect.value); } catch (error) { showEmbedError(String(error)); }
    post("state");
  }, { signal });

  const open = document.createElement("a");
  open.className = "embed-open";
  open.target = "_blank";
  open.rel = "noopener";
  open.textContent = "Open ↗";
  open.title = "Open this scenario in the full simulator";
  const full = new URL(location.href);
  for (const key of ["embed", "title", "controls", "origin"]) full.searchParams.delete(key);
  open.href = full.href;
  controls.append(caseSelect, open);

  const parameterPanel = initParameterPanel(viewport, host, options.showParameters, () => post("state"), message => post("error", { message }), signal);

  const refresh = (): void => {
    const mission = host.mission();
    title.textContent = mission.name;
    parameterPanel.refresh();
    const cases = resolveStudyCases(mission.cases, mission.parameters);
    caseSelect.hidden = cases.length === 0;
    const options = [{ id: "", name: "Base scenario" }, ...cases];
    if (caseSelect.options.length !== options.length || [...caseSelect.options].some((option, index) => option.value !== options[index]!.id)) {
      caseSelect.replaceChildren(...options.map(item => new Option(item.name, item.id)));
    }
    caseSelect.value = mission.activeCase ?? "";
  };
  const syncPlay = (): void => {
    const playing = host.playing();
    playButton.textContent = playing ? "❚❚" : "▶";
    playButton.title = playing ? "Pause" : "Play";
    playButton.setAttribute("aria-pressed", String(playing));
  };
  refresh();
  syncPlay();
  const unsubscribe = host.subscribe(() => { refresh(); syncPlay(); });
  signal.addEventListener("abort", unsubscribe);

  // Talk only to the page that framed us, and only to the named origin when one is given.
  const parent = window.parent !== window ? window.parent : null;
  const target = options.origin ?? "*";
  function post(kind: "ready" | "state" | "error", extra: Record<string, unknown> = {}): void {
    parent?.postMessage({ sim95: kind, ...embedState(host), ...extra }, target);
  }
  window.addEventListener("message", event => {
    if (!parent || event.source !== parent) return;
    if (options.origin && event.origin !== options.origin) return;
    const command = readEmbedCommand(event.data);
    if (!command) return;
    try {
      if (command.sim95 === "cinematic") {
        host.playCinematic("url" in command ? { url: command.url } : { script: command.script })
          .then(() => { syncPlay(); post("state"); }, error => post("error", { message: error instanceof Error ? error.message : String(error) }));
        return;
      }
      switch (command.sim95) {
        case "stopCinematic": host.stopCinematic(); break;
        case "play": host.play(); break;
        case "pause": host.pause(); break;
        case "seek": host.seek(command.t); break;
        case "rate": host.setRate(command.rate); break;
        case "case": host.selectCase(command.id); break;
        case "param": host.setParameter(command.id, command.value); break;
        case "follow": host.applyView({ follow: command.id }); break;
        case "select": host.applyView({ selectedId: command.id }); break;
        case "getState": break;
      }
      syncPlay();
      post("state");
    } catch (error) { post("error", { message: error instanceof Error ? error.message : String(error) }); }
  }, { signal });

  // Clock updates for the host, a few times a second while anything changes.
  let last = "";
  const timer = setInterval(() => {
    syncPlay();
    const cinematic = host.cinematic();
    const key = `${Math.round(host.timeOffsetS())}|${host.playing()}|${cinematic ? `${cinematic.title}|${Math.round(cinematic.t)}|${cinematic.paused}` : ""}`;
    if (key !== last) { last = key; post("state"); }
  }, 250);
  signal.addEventListener("abort", () => clearInterval(timer));
  post("ready");
}

function formatValue(parameter: StudyParameter, value: unknown): string {
  const text = typeof value === "number" ? String(Number(value.toPrecision(6))) : typeof value === "string" ? value : JSON.stringify(value);
  return parameter.unit ? `${text} ${parameter.unit}` : text;
}

/**
 * `params=1`: a small panel over the view with a control per study parameter, a slider for a
 * range or a list for choices. The scenario is rebuilt when a slider is let go, not while it
 * moves, since regenerating a large constellation can take a moment.
 */
function initParameterPanel(viewport: HTMLElement, host: EmbedHost, show: boolean, changed: () => void, failed: (message: string) => void, signal: AbortSignal): { refresh(): void } {
  const panel = document.createElement("div");
  panel.className = "embed-params";
  panel.setAttribute("role", "group");
  panel.setAttribute("aria-label", "Scenario parameters");
  panel.hidden = true;
  viewport.append(panel);
  let built = "";
  const controls = new Map<string, { input: HTMLInputElement | HTMLSelectElement; output: HTMLOutputElement; parameter: StudyParameter; choices: readonly unknown[] | null }>();

  const apply = (id: string, value: unknown): void => {
    try { host.setParameter(id, value); } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showEmbedError(message);
      failed(message);
    }
    changed();
  };

  const build = (parameters: readonly StudyParameter[]): void => {
    controls.clear();
    panel.replaceChildren(...parameters.map(parameter => {
      const row = document.createElement("label");
      row.className = "embed-param";
      if (parameter.description) row.title = parameter.description;
      const name = document.createElement("span");
      name.className = "embed-param-label";
      name.textContent = parameter.label;
      const output = document.createElement("output");
      output.className = "embed-param-value";
      const choices = parameterChoices(parameter);
      let input: HTMLInputElement | HTMLSelectElement;
      if (parameter.values) {
        // A short list of choices: a drop-down list.
        const select = document.createElement("select");
        select.replaceChildren(...parameter.values.map((value, index) => new Option(formatValue(parameter, value), String(index))));
        select.addEventListener("change", () => apply(parameter.id, parameter.values![Number(select.value)]), { signal });
        input = select;
        output.hidden = true;
      } else {
        const slider = document.createElement("input");
        slider.type = "range";
        slider.min = String(parameter.min);
        slider.max = String(parameter.max);
        slider.step = parameter.step !== undefined ? String(parameter.step) : String((parameter.max! - parameter.min!) / 200);
        slider.addEventListener("input", () => { output.textContent = formatValue(parameter, Number(slider.value)); }, { signal });
        slider.addEventListener("change", () => apply(parameter.id, Number(slider.value)), { signal });
        input = slider;
      }
      input.className = "embed-param-input";
      input.dataset.parameter = parameter.id;
      controls.set(parameter.id, { input, output, parameter, choices });
      row.append(name, input, output);
      return row;
    }));
  };

  return {
    refresh(): void {
      const mission = host.mission();
      const parameters = mission.parameters ?? [];
      panel.hidden = !show || parameters.length === 0;
      if (panel.hidden) return;
      const key = JSON.stringify(parameters);
      if (key !== built) { built = key; build(parameters); }
      for (const { input, output, parameter } of controls.values()) {
        const value = parameterValue(mission, parameter);
        output.textContent = formatValue(parameter, value);
        if (document.activeElement === input && input instanceof HTMLInputElement) continue;
        if (input instanceof HTMLSelectElement) {
          const index = parameter.values!.findIndex(choice => JSON.stringify(choice) === JSON.stringify(value));
          // A value the case gives that is not one of the choices shows as no selection.
          input.selectedIndex = index;
        } else if (typeof value === "number") input.value = String(value);
      }
    },
  };
}

/** Reports a failed start to the host page. */
export function postEmbedError(options: EmbedOptions, message: string): void {
  if (window.parent !== window) window.parent.postMessage({ sim95: "error", message }, options.origin ?? "*");
}
