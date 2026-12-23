// Analysis > Parametric Sweep: pick variables and ranges, run every combination, and read the
// runs off a parallel coordinates plot and a table.
import { getEarthOrientationModel } from "../../core/frames/frames.ts";
import { analysisTitle } from "../../core/study/study-runner.ts";
import type { StudyAnalysis } from "../../core/study/study.ts";
import { builtInSweepAnalyses, MAX_SWEEP_RUNS, sweepCsv, sweepInputs, sweepMission, sweepSize, sweepSubjects, sweepValues, type SweepAxis, type SweepOutput, type SweepRun, type SweepSubject, type SweepVariable } from "../../core/study/sweep.ts";
import type { Mission } from "../../core/types.ts";
import type { ClassicContext } from "../classic-context.ts";
import { download, element, errorText, input } from "../dom.ts";
import { createParallelPlot, plotNumber, type PlotAxis, type PlotRow } from "../sweep/parallel-plot.ts";
import { runSweep } from "../sweep/sweep-pool.ts";

const MAX_VARIABLES = 6, DEFAULT_STEPS = 5, TABLE_ROWS = 200;
/** Result axes shown before any are switched on. */
const SHOWN_RESULTS = 5;

interface Choice { subject: string; variable: string; from: string; to: string; steps: string }

export function initClassicSweep(context: ClassicContext, openModal: (id: string) => void): void {
  const { signal } = context;
  const status = (message: string): void => { element("sweep-status").textContent = message; };
  let subjects: readonly SweepSubject[] = [];
  let choices: Choice[] = [];
  let analyses: readonly StudyAnalysis[] = [];
  const chosen = new Map<string, boolean>();
  /** The scenario the form was filled in for. */
  let formFor = "";
  let stop: (() => void) | null = null;
  let swept: { mission: Mission; axes: readonly SweepAxis[] } | null = null;
  let runs: SweepRun[] = [];
  let outputs: readonly SweepOutput[] = [];
  let axisShown = new Map<string, boolean>();
  let picked: number | null = null;
  let sort: { id: string; down: boolean } | null = null;
  let redraw = 0;

  const plot = createParallelPlot(element("sweep-plot"), { select: id => pick(id), filter: () => renderTable() }, signal);

  const variableOf = (choice: Choice): SweepVariable | undefined => subjects.find(item => item.id === choice.subject)?.variables.find(item => item.id === choice.variable);
  const choiceFor = (subject: SweepSubject, variable: SweepVariable): Choice => ({
    subject: subject.id, variable: variable.id, from: String(variable.from), to: String(variable.to),
    steps: String(Math.min(DEFAULT_STEPS, variable.choices?.length ?? DEFAULT_STEPS)),
  });
  const axes = (): SweepAxis[] => choices.map(choice => {
    const variable = variableOf(choice)!, subject = subjects.find(item => item.id === choice.subject)!;
    const several = choices.some(other => other !== choice && variableOf(other)?.label === variable.label);
    let values: readonly number[];
    try { values = sweepValues(variable, choice.from.trim() ? Number(choice.from) : NaN, choice.to.trim() ? Number(choice.to) : NaN, Number(choice.steps)); }
    catch (error) { throw new RangeError(`${variable.label}: ${errorText(error)}`); }
    return { id: variable.id, label: several ? `${subject.name} ${variable.label}` : variable.label, unit: variable.unit, paths: variable.paths, scale: variable.scale, values };
  });
  /** Two variables can name one value, such as a parameter and the constellation setting behind it. */
  const checked = (): SweepAxis[] => {
    const list = axes(), owner = new Map<string, SweepAxis>();
    for (const axis of list) for (const path of axis.paths) {
      const other = owner.get(path);
      if (other) throw new RangeError(`${other.label} and ${axis.label} set the same value`);
      owner.set(path, axis);
    }
    return list;
  };
  const durationS = (): number => {
    const hours = input("sweep-duration").valueAsNumber;
    if (!(hours >= 0.1 && hours <= 168)) throw new RangeError("Duration must be 0.1 to 168 h");
    return hours * 3600;
  };

  function renderCount(): void {
    if (stop) return;
    const run = element<HTMLButtonElement>("sweep-run");
    try {
      const count = sweepSize(checked()), some = analyses.some(item => chosen.get(item.id));
      durationS();
      run.disabled = count < 1 || count > MAX_SWEEP_RUNS || !some;
      status(!some ? "Choose an analysis" : count > MAX_SWEEP_RUNS ? `${count.toLocaleString("en")} runs; the most is ${MAX_SWEEP_RUNS.toLocaleString("en")}` : count === 1 ? "1 run" : `${count.toLocaleString("en")} runs`);
    } catch (error) { run.disabled = true; status(errorText(error)); }
  }

  function renderRows(): void {
    const taken = new Set(choices.map(choice => choice.variable));
    element("sweep-rows").replaceChildren(...choices.map((choice, index) => {
      const row = document.createElement("tr");
      const cell = (node: HTMLElement): void => { const td = document.createElement("td"); td.append(node); row.append(td); };
      const pickList = (label: string, options: readonly { id: string; name: string; disabled?: boolean }[], value: string, change: (value: string) => void): void => {
        const list = document.createElement("select");
        list.setAttribute("aria-label", label);
        list.append(...options.map(item => { const option = new Option(item.name, item.id); option.disabled = item.disabled ?? false; return option; }));
        list.value = value;
        list.addEventListener("change", () => { change(list.value); renderRows(); renderCount(); });
        cell(list);
      };
      const subject = subjects.find(item => item.id === choice.subject)!;
      const free = (item: SweepSubject): SweepVariable | undefined => item.variables.find(variable => variable.id === choice.variable || !taken.has(variable.id));
      pickList("Object", subjects.map(item => ({ id: item.id, name: item.name, disabled: !free(item) })), choice.subject, id => {
        const next = subjects.find(item => item.id === id)!;
        choices[index] = choiceFor(next, free(next)!);
      });
      pickList("Variable", subject.variables.map(item => ({ id: item.id, name: item.unit ? `${item.label} (${item.unit})` : item.label, disabled: item.id !== choice.variable && taken.has(item.id) })), choice.variable, id => {
        choices[index] = choiceFor(subject, subject.variables.find(item => item.id === id)!);
      });
      for (const [label, key] of [["From", "from"], ["To", "to"], ["Steps", "steps"]] as const) {
        const box = document.createElement("input");
        box.type = "number";
        box.step = "any";
        box.value = choice[key];
        box.setAttribute("aria-label", label);
        const current = variableOf(choice)?.current;
        if (key !== "steps" && current !== null && current !== undefined) box.title = `Now ${current}`;
        box.addEventListener("input", () => { choice[key] = box.value; renderCount(); });
        cell(box);
      }
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn";
      remove.textContent = "×";
      remove.setAttribute("aria-label", "Remove variable");
      remove.disabled = choices.length === 1;
      remove.addEventListener("click", () => { choices.splice(index, 1); renderRows(); renderCount(); });
      cell(remove);
      return row;
    }));
    element<HTMLButtonElement>("sweep-add").disabled = choices.length >= MAX_VARIABLES || !subjects.some(item => item.variables.some(variable => !taken.has(variable.id)));
  }

  function renderAnalyses(): void {
    element("sweep-analyses").replaceChildren(...analyses.map(analysis => {
      const label = document.createElement("label"), box = document.createElement("input");
      box.type = "checkbox";
      box.checked = chosen.get(analysis.id) ?? false;
      box.addEventListener("change", () => { chosen.set(analysis.id, box.checked); renderCount(); });
      label.append(box, ` ${analysisTitle(analysis)}`);
      return label;
    }));
  }

  /** Fills the form from the scenario, keeping what was entered while it still fits. */
  function prepare(): void {
    const mission = context.getMission();
    subjects = sweepSubjects(mission);
    const declared = mission.analyses ?? [];
    analyses = [...declared, ...builtInSweepAnalyses(mission, 86400)];
    const key = JSON.stringify([mission.name, mission.epochUnixS]);
    if (key !== formFor) {
      formFor = key;
      choices = [];
      chosen.clear();
      input("sweep-duration").value = String(Math.min(168, (mission.study?.durationS ?? 86400) / 3600));
      const first = declared.length ? declared[0]! : analyses.find(item => item.id === "sweep-contacts") ?? analyses[0];
      if (first) chosen.set(first.id, true);
      if (runs.length || stop) clear();
    }
    choices = choices.filter(variableOf);
    if (!choices.length) {
      const selection = context.getSelection(), satellite = mission.satellites.find(item => item.id === selection.satelliteId);
      // Declared parameters first, then what is selected, then the first constellation.
      const ids = ["parameters", selection.kind === "satellite" ? satellite?.id : selection.kind === "station" ? selection.stationId : null, satellite?.groupId, ...mission.groups.map(item => item.id)];
      const subject = ids.map(id => subjects.find(item => item.id === id)).find(item => item !== undefined) ?? subjects[0];
      if (subject) {
        const inclination = subject.id === "parameters" ? undefined : subject.variables.find(item => item.label === "Inc");
        choices = [...new Set([subject.variables[0]!, inclination ?? subject.variables[1] ?? subject.variables[0]!])].map(variable => choiceFor(subject, variable));
      }
    }
    renderRows();
    renderAnalyses();
    renderCount();
  }

  function clear(): void {
    stop?.();
    stop = null;
    runs = [];
    outputs = [];
    swept = null;
    sort = null;
    axisShown = new Map();
    plot.reset();
    pick(null);
    element("sweep-output").hidden = true;
    element("sweep-progress").hidden = true;
    element("sweep-run").textContent = "Run";
    element<HTMLButtonElement>("sweep-csv").disabled = true;
  }

  /** Whether the scenario is still the one that was swept, apart from the values the sweep set. */
  function unchanged(): boolean {
    const good = runs.find(run => run.outputs.length);
    if (!swept || !good) return false;
    const same = (mission: Mission): string => { const { view: _view, ...rest } = sweepMission(mission, swept!.axes, good.inputs); return JSON.stringify(rest); };
    try { return same(context.getMission()) === same(swept.mission); } catch { return false; }
  }

  function pick(id: number | null): void {
    picked = id;
    element<HTMLButtonElement>("sweep-load").disabled = id === null;
    for (const row of element("sweep-table").querySelectorAll<HTMLElement>("tbody tr")) row.setAttribute("aria-selected", String(Number(row.dataset.run) === id));
  }

  const outputLabel = (item: SweepOutput): string => outputs.some(other => other.id !== item.id && other.label === item.label) ? `${item.analysis}: ${item.label}` : item.label;
  const plotAxes = (): PlotAxis[] => [
    ...swept!.axes.map(axis => ({ id: axis.id, label: axis.label, unit: axis.unit, input: true, ticks: [...axis.values].sort((a, b) => a - b) })),
    ...outputs.filter(item => axisShown.get(item.id)).map(item => ({ id: item.id, label: outputLabel(item), unit: item.unit, input: false })),
  ];
  const plotRows = (): PlotRow[] => runs.filter(run => run.outputs.length).map(run => ({
    id: run.index, values: new Map([...swept!.axes.map((axis, k) => [axis.id, run.inputs[k]!] as const), ...run.outputs.map(item => [item.id, item.value] as const)]),
  }));

  function renderResults(finished: boolean): void {
    if (!swept) return;
    const seen = new Map(outputs.map(item => [item.id, item]));
    for (const run of runs) for (const item of run.outputs) if (!seen.has(item.id)) seen.set(item.id, item);
    outputs = [...seen.values()];
    // Results that are the same in every run say nothing until asked for.
    if (finished || !axisShown.size) {
      const varies = (id: string): boolean => new Set(runs.flatMap(run => run.outputs.filter(item => item.id === id).map(item => item.value))).size > 1;
      const best = outputs.filter(item => varies(item.id)), first = new Set((best.length ? best : outputs).slice(0, SHOWN_RESULTS).map(item => item.id));
      axisShown = new Map(outputs.map(item => [item.id, first.has(item.id)]));
    }
    const rows = plotRows();
    element("sweep-output").hidden = rows.length === 0;
    if (!rows.length) return;
    plot.show(plotAxes(), rows);
    renderTable();
    element("sweep-axes").replaceChildren(...outputs.map(item => {
      const label = document.createElement("label"), box = document.createElement("input");
      box.type = "checkbox";
      box.checked = axisShown.get(item.id) ?? false;
      box.addEventListener("change", () => { axisShown.set(item.id, box.checked); plot.show(plotAxes(), plotRows()); renderTable(); });
      label.append(box, ` ${outputLabel(item)}`);
      return label;
    }));
  }

  function renderTable(): void {
    if (!swept) return;
    const columns = plot.axes(), table = element("sweep-table");
    const value = (row: PlotRow, id: string): number => row.values.get(id) ?? Infinity;
    const rows = [...plot.kept()].sort((a, b) => sort ? (value(a, sort.id) - value(b, sort.id) || 0) * (sort.down ? -1 : 1) || a.id - b.id : a.id - b.id);
    const head = document.createElement("thead"), line = document.createElement("tr"), body = document.createElement("tbody");
    const heading = (text: string, id: string | null): void => {
      const th = document.createElement("th"), button = document.createElement("button");
      th.setAttribute("aria-sort", sort?.id === id && id !== null ? sort!.down ? "descending" : "ascending" : "none");
      button.type = "button";
      button.textContent = text;
      button.addEventListener("click", () => { sort = id === null ? null : { id, down: sort?.id === id && !sort.down }; renderTable(); });
      th.append(button);
      line.append(th);
    };
    heading("Run", null);
    for (const axis of columns) heading(axis.unit ? `${axis.label} (${axis.unit})` : axis.label, axis.id);
    head.append(line);
    for (const row of rows.slice(0, TABLE_ROWS)) {
      const tr = document.createElement("tr");
      tr.tabIndex = 0;
      tr.dataset.run = String(row.id);
      tr.setAttribute("aria-selected", String(row.id === picked));
      for (const text of [String(row.id + 1), ...columns.map(axis => { const number = row.values.get(axis.id); return number === null || number === undefined ? "none" : plotNumber(number); })]) {
        const td = document.createElement("td");
        td.textContent = text;
        tr.append(td);
      }
      const choose = (): void => { pick(row.id); plot.select(row.id); };
      tr.addEventListener("click", choose);
      tr.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); choose(); } });
      body.append(tr);
    }
    table.replaceChildren(head, body);
    if (!stop) summary(rows.length);
  }

  function summary(kept: number): void {
    const good = runs.filter(run => run.outputs.length).length, bad = runs.filter(run => run.error);
    const failed = bad.length ? `; ${bad.length} failed (${bad[0]!.error})` : "";
    status(`${kept < good ? `${kept} of ${good}` : good} runs${failed}`);
  }

  function finish(message?: string): void {
    stop = null;
    clearTimeout(redraw);
    redraw = 0;
    element("sweep-run").textContent = "Run";
    element("sweep-progress").hidden = true;
    element<HTMLButtonElement>("sweep-csv").disabled = runs.length === 0;
    renderResults(true);
    if (message) status(message); else if (!runs.some(run => run.outputs.length)) summary(0);
  }

  function start(): void {
    if (stop) { stop(); finish(`Stopped after ${runs.length} runs`); return; }
    let job: { mission: Mission; axes: readonly SweepAxis[]; analyses: readonly StudyAnalysis[] };
    try {
      const mission = context.getMission(), span = durationS();
      const built = new Map(builtInSweepAnalyses(mission, span).map(item => [item.id, item]));
      job = { mission, axes: checked(), analyses: analyses.filter(item => chosen.get(item.id)).map(item => built.get(item.id) ?? item) };
    } catch (error) { status(errorText(error)); return; }
    const count = sweepSize(job.axes), progress = element<HTMLProgressElement>("sweep-progress");
    clear();
    swept = job;
    progress.hidden = false;
    progress.max = count;
    progress.value = 0;
    element("sweep-run").textContent = "Stop";
    status(`0 of ${count} runs`);
    stop = runSweep({ ...job, eop: getEarthOrientationModel().eop ?? null }, count, {
      run(run) {
        runs.push(run);
        progress.value = runs.length;
        status(`${runs.length} of ${count} runs`);
        redraw ||= window.setTimeout(() => { redraw = 0; renderResults(false); }, 250);
      },
      done: () => finish(),
      failed: message => finish(`Sweep failed: ${message}`),
    });
  }

  function load(): void {
    const run = runs.find(item => item.index === picked);
    if (!swept || !run) return;
    if (!unchanged()) { status("The scenario has changed since this sweep. Run it again."); return; }
    try {
      context.commitMission(sweepMission(context.getMission(), swept.axes, sweepInputs(swept.axes, run.index)),
        `Run ${run.index + 1}: ${swept.axes.map((axis, k) => `${axis.label} ${plotNumber(run.inputs[k]!)}${axis.unit ? ` ${axis.unit}` : ""}`).join(", ")}`);
      element("sweep-modal").style.display = "none";
    } catch (error) { status(`Run not loaded: ${errorText(error)}`); }
  }

  element("sweep-add").addEventListener("click", () => {
    const taken = new Set(choices.map(choice => choice.variable)), last = subjects.find(item => item.id === choices.at(-1)?.subject);
    const subject = [last, ...subjects].find(item => item?.variables.some(variable => !taken.has(variable.id)));
    if (!subject) return;
    choices.push(choiceFor(subject, subject.variables.find(variable => !taken.has(variable.id))!));
    renderRows();
    renderCount();
  }, { signal });
  element("sweep-duration").addEventListener("input", renderCount, { signal });
  element("sweep-run").addEventListener("click", start, { signal });
  element("sweep-load").addEventListener("click", load, { signal });
  element("sweep-csv").addEventListener("click", () => { if (swept) download("sweep.csv", sweepCsv(swept.axes, runs), "text/csv"); }, { signal });
  signal.addEventListener("abort", () => stop?.(), { once: true });
  context.registerAction("open-sweep", () => {
    prepare();
    if (!subjects.length) { context.report("Add a satellite or ground target first"); return; }
    openModal("sweep-modal");
    if (runs.length && !stop) renderResults(false);
  });
}
