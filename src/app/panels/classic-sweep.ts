// Analysis > Parameter Sweep: pick variables and ranges, values worked out by formula, constraints
// and objectives; make the runs, and read them off a parallel coordinates plot and a table.
import { getEarthOrientationModel } from "../../core/frames/frames.ts";
import { analysisTitle } from "../../core/study/study-runner.ts";
import type { StudyAnalysis } from "../../core/study/study.ts";
import { judgeSweep, planSweep, sweepAnalyses, sweepPlanCsv, sweepResults, type SweepPlan, type SweepResult, type SweepVerdict } from "../../core/study/sweep-plan.ts";
import { MAX_SWEEP_FORMULAS, MAX_SWEEP_VARIABLES, sweepName, type SweepConstraint, type SweepObjective, type SweepSetup, type SweepTarget } from "../../core/study/sweep-setup.ts";
import { sweepMission, sweepPathVariable, sweepSubjects, type SweepOutput, type SweepRun, type SweepSubject, type SweepVariable } from "../../core/study/sweep.ts";
import type { Mission } from "../../core/types.ts";
import type { ClassicContext } from "../classic-context.ts";
import { download, element, errorText, input, select } from "../dom.ts";
import { createParallelPlot, plotNumber, type PlotAxis, type PlotRow } from "../sweep/parallel-plot.ts";
import { runSweep } from "../sweep/sweep-pool.ts";

const DEFAULT_STEPS = 5, TABLE_ROWS = 200;
/** Result axes shown before any are switched on. */
const SHOWN_RESULTS = 5;
/** Choices in an Object list besides the scenario's own objects. */
const OWN = "~own", PATH = "~path", FORMULA = "~formula";
const FORMULA_HELP = "Names with + − * / **, comparisons, && ||, a ? b : c, and functions such as min, max, sqrt, sind, atand, log10, interp";

/** `subject` is an object's id, OWN for a variable of the user's own or PATH for any setting; `variable` is then a setting's id or a path. */
interface Target { subject: string; variable: string }
interface Choice extends Target { name: string; unit: string; spacing: "linear" | "log" | "list"; from: string; to: string; steps: string; values: string }
interface ValueRow { name: string; unit: string; formula: string }
interface SettingRow extends Target { formula: string }
interface Quantity { of: string; formula: boolean }
interface ConstraintRow extends Quantity { is: "min" | "max" | "between" | "equal" | "true"; low: string; high: string }
interface ObjectiveRow extends Quantity { goal: SweepObjective["goal"]; target: string; weight: string }

export function initClassicSweep(context: ClassicContext, openModal: (id: string) => void): void {
  const { signal } = context;
  const status = (message: string): void => { element("sweep-status").textContent = message; };
  let subjects: readonly SweepSubject[] = [];
  let choices: Choice[] = [], values: ValueRow[] = [], settings: SettingRow[] = [], constraints: ConstraintRow[] = [], objectives: ObjectiveRow[] = [];
  let analyses: readonly StudyAnalysis[] = [];
  let results: readonly SweepResult[] = [];
  const chosen = new Map<string, boolean>();
  /** The scenario the form was filled in for. */
  let formFor = "";
  let stop: (() => void) | null = null;
  let swept: { mission: Mission; plan: SweepPlan; setup: SweepSetup } | null = null;
  let runs: SweepRun[] = [];
  let outputs: readonly SweepOutput[] = [];
  let verdicts: ReadonlyMap<number, SweepVerdict> = new Map();
  let axisShown = new Map<string, boolean>();
  let picked: number | null = null;
  let sort: { id: string; down: boolean } | null = null;
  let redraw = 0;
  /** Why the runs made cannot be judged by what the form now says, such as a result they do not have. */
  let unjudged = "";
  /** Brings lists of names and formulas on screen up to date without making them again. */
  const refreshers = new Map<string, (() => void)[]>();

  const plot = createParallelPlot(element("sweep-plot"), { select: id => pick(id), filter: () => renderTable() }, signal);

  // ---- What the form says ------------------------------------------------------------------

  const variableOf = (target: Target): SweepVariable | undefined => {
    if (target.subject !== PATH) return subjects.find(item => item.id === target.subject)?.variables.find(item => item.id === target.variable);
    try { return sweepPathVariable(context.getMission(), target.variable); } catch { return undefined; }
  };
  const takenNames = (): Set<string> => new Set([...choices.map(item => item.name), ...values.map(item => item.name), ...results.map(item => item.name)]);
  const choiceFor = (subject: string, variable: SweepVariable): Choice => ({
    subject, variable: variable.id, name: sweepName(variable.label, takenNames()), unit: "", spacing: "linear", from: String(variable.from), to: String(variable.to),
    steps: String(Math.min(DEFAULT_STEPS, variable.choices?.length ?? DEFAULT_STEPS)), values: "",
  });
  const chosenResults = (): readonly SweepResult[] => results.filter(item => chosen.get(item.analysisId));
  const durationS = (): number => {
    const hours = input("sweep-duration").valueAsNumber;
    if (!(hours >= 0.1 && hours <= 168)) throw new RangeError("Duration must be 0.1 to 168 h");
    return hours * 3600;
  };
  const number = (text: string, what: string): number => {
    const value = text.trim() ? Number(text) : NaN;
    if (!Number.isFinite(value)) throw new RangeError(`${what}: enter a number`);
    return value;
  };
  const targetOf = ({ subject, variable }: Target): SweepTarget => {
    if (subject !== PATH) return { object: subject, setting: variableOf({ subject, variable })!.key };
    if (!variable.trim()) throw new RangeError("Enter the path of a setting, such as satellites[sat-1].orbit.eccentricity");
    return { path: variable.trim() };
  };
  /** What judges the runs, which can change after they are made. */
  const judging = (): Pick<SweepSetup, "values" | "constraints" | "objectives"> => ({
    ...(values.length ? { values: values.map(({ name, unit, formula }) => ({ name, ...(unit.trim() ? { unit: unit.trim() } : {}), formula })) } : {}),
    ...(constraints.length ? { constraints: constraints.map(({ of, is, low, high }, k): SweepConstraint => {
      const where = `Constraint ${k + 1}`;
      return { of, ...(is === "min" || is === "between" || is === "equal" ? { min: number(low, where) } : {}), ...(is === "max" || is === "equal" ? { max: number(low, where) } : is === "between" ? { max: number(high, where) } : {}) };
    }) } : {}),
    ...(objectives.length ? { objectives: objectives.map(({ of, goal, target, weight }, k): SweepObjective => ({
      of, goal, ...(goal === "target" ? { target: number(target, `Objective ${k + 1}`) } : {}), ...(Number(weight) === 1 ? {} : { weight: number(weight, `Objective ${k + 1} weight`) }),
    })) } : {}),
  });
  const setupOf = (): SweepSetup => {
    const random = select("sweep-sampling").value === "random";
    return {
      variables: choices.map(choice => {
        const { name, unit, spacing, from, to, steps } = choice, own = choice.subject === OWN;
        const base = { name, ...(own ? unit.trim() ? { unit: unit.trim() } : {} : targetOf(choice)) };
        if (spacing === "list") return { ...base, values: choice.values.split(/[\s,;]+/).filter(Boolean).map(item => number(item, name)) };
        return { ...base, from: number(from, name), to: number(to, name), ...(random ? {} : { steps: number(steps, name) }), ...(spacing === "log" ? { spacing } : {}) };
      }),
      ...judging(),
      ...(settings.length ? { settings: settings.map(item => ({ ...targetOf(item), formula: item.formula })) } : {}),
      analyses: analyses.filter(item => chosen.get(item.id)).map(item => item.id),
      durationS: durationS(),
      ...(random ? { sampling: "random" as const, runs: number(input("sweep-count").value, "Runs"), seed: number(input("sweep-seed").value, "Seed") } : {}),
    };
  };

  function renderCount(): void {
    if (stop) return;
    const run = element<HTMLButtonElement>("sweep-run");
    try {
      const { points, ruledOut } = planSweep(context.getMission(), setupOf(), subjects), some = analyses.some(item => chosen.get(item.id));
      run.disabled = !some;
      status(!some ? "Choose an analysis" : `${points.length === 1 ? "1 run" : `${points.length.toLocaleString("en")} runs`}${ruledOut ? ` (constraints rule out ${ruledOut.toLocaleString("en")} more)` : ""}`);
    } catch (error) { run.disabled = true; status(errorText(error)); }
  }

  /** After a change to a formula, constraint or objective: the runs already made are judged again. */
  function judgeAgain(): void {
    renderCount();
    if (!runs.length || stop || element<HTMLButtonElement>("sweep-run").disabled) return;
    renderResults(false);
  }

  const refresh = (): void => { for (const list of refreshers.values()) for (const item of list) item(); };

  /** A name was changed: formulas that use it, and the runs already made, follow. */
  function rename(from: string, to: string): void {
    if (from && from !== to && /^[A-Za-z_]\w*$/.test(to)) {
      const word = new RegExp(`\\b${from}\\b`, "g");
      for (const row of [...values, ...settings]) row.formula = row.formula.replace(word, to);
      for (const row of [...constraints, ...objectives]) row.of = row.of.replace(word, to);
      if (swept) swept.plan = { ...swept.plan, axes: swept.plan.axes.map(axis => axis.name === from ? { ...axis, name: to } : axis) };
    }
    refresh();
    judgeAgain();
  }

  // ---- The form ----------------------------------------------------------------------------

  /** Makes a part of the form again, leaving the focus on the same field. */
  function rebuild(part: HTMLElement, rows: readonly HTMLElement[]): void {
    const at = document.activeElement, row = at instanceof HTMLElement && part.contains(at) ? [...part.children].findIndex(item => item.contains(at)) : -1;
    part.replaceChildren(...rows);
    if (row >= 0) (part.children[row] ?? part.lastElementChild)?.querySelector<HTMLElement>(`[aria-label="${at!.getAttribute("aria-label")}"]`)?.focus();
  }
  const box = (label: string, value: string, typed: (value: string) => void, type: "number" | "text" = "number", placeholder = ""): HTMLInputElement => {
    const node = document.createElement("input");
    node.type = type;
    if (type === "number") node.step = "any"; else { node.spellcheck = false; node.autocomplete = "off"; }
    node.value = value;
    node.placeholder = placeholder;
    node.setAttribute("aria-label", label);
    node.addEventListener("input", () => typed(node.value));
    return node;
  };
  const nameBox = (row: { name: string }): HTMLInputElement => {
    const node = box("Name", row.name, () => undefined, "text", "name");
    node.title = "What formulas call it";
    node.addEventListener("change", () => { const from = row.name; row.name = node.value.trim(); rename(from, row.name); });
    return node;
  };
  type Options = readonly { id: string; name: string; disabled?: boolean }[];
  const pickList = (label: string, options: Options, value: string, change: (value: string) => void): HTMLSelectElement => {
    const list = document.createElement("select");
    list.setAttribute("aria-label", label);
    list.append(...options.map(item => { const option = new Option(item.name, item.id); option.disabled = item.disabled ?? false; return option; }));
    list.value = value;
    list.addEventListener("change", () => change(list.value));
    return list;
  };
  const removeButton = (what: string, remove: () => void): HTMLButtonElement => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn sweep-remove";
    button.textContent = "×";
    button.setAttribute("aria-label", `Remove ${what}`);
    button.addEventListener("click", remove);
    return button;
  };
  /** Everything a formula can name, in groups. `early` leaves out what is known only after a run. */
  function nameOptions(early: boolean, except = ""): HTMLOptGroupElement[] {
    const group = (label: string, items: readonly (readonly [string, string])[]): HTMLOptGroupElement[] => {
      if (!items.length) return [];
      const node = document.createElement("optgroup");
      node.label = label;
      node.append(...items.map(([name, text]) => { const option = new Option(text, name); option.title = name; return option; }));
      return [node];
    };
    const own = values.filter(item => item.name && item.name !== except).map(item => [item.name, item.name] as const);
    return [
      ...group("Variables", choices.filter(item => item.name).map(item => [item.name, item.name])),
      ...group("Calculated values", own),
      ...(early ? [] : analyses.filter(item => chosen.get(item.id)).flatMap(item => group(analysisTitle(item), results.filter(result => result.analysisId === item.id).map(result => [result.name, result.unit ? `${result.label} (${result.unit})` : result.label])))),
    ];
  }
  /** A formula field with a list that puts a name in at the cursor. */
  function formulaFields(part: string, get: () => string, set: (value: string) => void, early: boolean, except: () => string = () => ""): readonly HTMLElement[] {
    const field = box("Formula", get(), set, "text", "formula");
    field.className = "formula";
    field.title = FORMULA_HELP;
    const insert = document.createElement("select");
    insert.setAttribute("aria-label", "Insert a name");
    const fill = (): void => { insert.replaceChildren(new Option("Insert…", ""), ...nameOptions(early, except())); if (field.value !== get()) field.value = get(); };
    insert.addEventListener("change", () => {
      field.setRangeText(insert.value, field.selectionStart ?? field.value.length, field.selectionEnd ?? field.value.length, "end");
      insert.value = "";
      set(field.value);
      field.focus();
    });
    fill();
    refreshers.get(part)!.push(fill);
    return [field, insert];
  }
  /** A list of quantities by name, or a formula. */
  function quantityFields(part: string, row: Quantity, again: () => void): readonly HTMLElement[] {
    const list = document.createElement("select");
    list.setAttribute("aria-label", "Quantity");
    const fill = (): void => {
      list.replaceChildren(...nameOptions(false), new Option("Formula…", FORMULA));
      list.value = row.formula ? FORMULA : row.of;
      // Something since removed, or from an analysis that is not chosen, stays in view as it was.
      if (list.selectedIndex < 0) { list.prepend(new Option(row.of, row.of)); list.value = row.of; }
    };
    list.addEventListener("change", () => { row.formula = list.value === FORMULA; if (!row.formula) row.of = list.value; again(); judgeAgain(); });
    fill();
    refreshers.get(part)!.push(fill);
    return row.formula ? [list, ...formulaFields(part, () => row.of, value => { row.of = value; judgeAgain(); }, false)] : [list];
  }
  /** The Object and Variable fields of something that sets the scenario. */
  function targetFields(row: Target, own: boolean, taken: ReadonlySet<string>, change: (next: Target) => void, typed: () => void): readonly HTMLElement[] {
    const free = (item: SweepSubject): SweepVariable | undefined => item.variables.find(variable => variable.id === row.variable || !taken.has(variable.id));
    const objects: Options = [...subjects.map(item => ({ id: item.id, name: item.name, disabled: !free(item) })), ...(own ? [{ id: OWN, name: "My variable" }] : []), { id: PATH, name: "Any setting" }];
    const object = pickList("Object", objects, row.subject, id => {
      const subject = subjects.find(item => item.id === id);
      change({ subject: id, variable: subject ? free(subject)!.id : "" });
    });
    if (row.subject === OWN) return [object];
    if (row.subject === PATH) {
      const path = box("Path", row.variable, value => { row.variable = value; typed(); }, "text", "satellites[id].orbit.eccentricity");
      path.title = "Where the setting is in the scenario file. Angles are in degrees, everything else in the file's units";
      return [object, path];
    }
    const subject = subjects.find(item => item.id === row.subject)!;
    return [object, pickList("Variable", subject.variables.map(item => ({ id: item.id, name: item.unit ? `${item.label} (${item.unit})` : item.label, disabled: item.id !== row.variable && taken.has(item.id) })), row.variable, id => change({ subject: row.subject, variable: id }))];
  }
  const takenSettings = (): Set<string> => new Set([...choices, ...settings].map(item => item.variable));

  function renderRows(): void {
    const taken = takenSettings(), random = select("sweep-sampling").value === "random";
    const changed = (): void => { renderAll(); judgeAgain(); };
    rebuild(element("sweep-rows"), choices.map((choice, index) => {
      const row = document.createElement("tr");
      const cell = (node: HTMLElement, span = 1): void => { const td = document.createElement("td"); td.colSpan = span; td.append(node); row.append(td); };
      const variable = variableOf(choice);
      const fields = targetFields(choice, true, taken, next => {
        const was = choice.name, before = variableOf(choice);
        // A name that came from the setting follows it; one the user gave stays.
        const given = before !== undefined && !new RegExp(`^${sweepName(before.label)}(_\\d+)?$`).test(was);
        choice.name = "";
        const found = variableOf(next), fresh = found ? choiceFor(next.subject, found)
          : { ...choice, ...next, spacing: "linear" as const, name: next.subject === OWN ? sweepName("x", takenNames()) : sweepName("setting", takenNames()), from: "0", to: "1", steps: String(DEFAULT_STEPS) };
        choices[index] = given ? { ...fresh, name: was } : fresh;
        changed();
      }, () => {
        // The path is complete once it finds a number: its range starts around that.
        const found = variableOf(choice);
        if (found) { choice.from = String(found.from); choice.to = String(found.to); for (const [label, value] of [["From", choice.from], ["To", choice.to]] as const) { const node = row.querySelector<HTMLInputElement>(`[aria-label="${label}"]`); if (node) node.value = value; } }
        renderCount();
      });
      for (const field of fields) cell(field);
      if (choice.subject === OWN) cell(box("Unit", choice.unit, value => { choice.unit = value; }, "text", "unit"));
      cell(nameBox(choice));
      cell(pickList("Spacing", [{ id: "linear", name: "Even" }, { id: "log", name: "Log" }, { id: "list", name: "List" }], choice.spacing, value => { choice.spacing = value as Choice["spacing"]; renderRows(); renderCount(); }));
      if (choice.spacing === "list") cell(box("Values", choice.values, value => { choice.values = value; renderCount(); }, "text", "500, 600, 800"), 3);
      else for (const [label, key] of [["From", "from"], ["To", "to"], ["Steps", "steps"]] as const) {
        const field = box(label, choice[key], value => { choice[key] = value; renderCount(); });
        if (key === "steps") field.disabled = random;
        else if (variable && variable.current !== null) field.title = `Now ${variable.current}`;
        cell(field);
      }
      const remove = removeButton("variable", () => { choices.splice(index, 1); changed(); });
      remove.disabled = choices.length === 1;
      cell(remove);
      return row;
    }));
    element<HTMLButtonElement>("sweep-add").disabled = choices.length >= MAX_SWEEP_VARIABLES;
  }

  const item = (...fields: readonly HTMLElement[]): HTMLElement => { const row = document.createElement("div"); row.className = "sweep-item"; row.append(...fields); return row; };
  const words = (text: string): HTMLElement => { const span = document.createElement("span"); span.textContent = text; return span; };
  /** Fills one of the four formula sections. */
  function section<Row>(part: string, what: string, rows: Row[], fields: (row: Row, again: () => void) => readonly HTMLElement[]): void {
    const again = (): void => {
      refreshers.set(part, []);
      rebuild(element(`sweep-${part}`), rows.map((row, index) => item(...fields(row, again), removeButton(what, () => { rows.splice(index, 1); renderAll(); judgeAgain(); }))));
    };
    again();
    element<HTMLButtonElement>(`sweep-add-${what}`).disabled = rows.length >= MAX_SWEEP_FORMULAS;
  }

  function renderAll(): void {
    renderRows();
    section("values", "value", values, row => [
      nameBox(row), words("="), ...formulaFields("values", () => row.formula, value => { row.formula = value; judgeAgain(); }, false, () => row.name),
      box("Unit", row.unit, value => { row.unit = value; judgeAgain(); }, "text", "unit"),
    ]);
    section("settings", "setting", settings, row => [
      ...targetFields(row, false, takenSettings(), next => { Object.assign(row, next); renderAll(); renderCount(); }, renderCount),
      words("="), ...formulaFields("settings", () => row.formula, value => { row.formula = value; renderCount(); }, true),
    ]);
    section("constraints", "constraint", constraints, (row, again) => {
      const met = words("");
      met.className = "sweep-met";
      return [
        ...quantityFields("constraints", row, again),
        pickList("Condition", [{ id: "min", name: "at least" }, { id: "max", name: "at most" }, { id: "between", name: "between" }, { id: "equal", name: "equal to" }, { id: "true", name: "is true" }], row.is, value => { row.is = value as ConstraintRow["is"]; again(); judgeAgain(); }),
        ...(row.is === "true" ? [] : [box("Limit", row.low, value => { row.low = value; judgeAgain(); })]),
        ...(row.is === "between" ? [words("and"), box("Upper limit", row.high, value => { row.high = value; judgeAgain(); })] : []),
        met,
      ];
    });
    section("objectives", "objective", objectives, (row, again) => [
      pickList("Goal", [{ id: "max", name: "Maximize" }, { id: "min", name: "Minimize" }, { id: "target", name: "Bring close" }], row.goal, value => { row.goal = value as ObjectiveRow["goal"]; again(); judgeAgain(); }),
      ...quantityFields("objectives", row, again),
      ...(row.goal === "target" ? [words("to"), box("Target", row.target, value => { row.target = value; judgeAgain(); })] : []),
      words("Weight"), box("Weight", row.weight, value => { row.weight = value; judgeAgain(); }),
    ]);
  }

  function renderAnalyses(): void {
    element("sweep-analyses").replaceChildren(...analyses.map(analysis => {
      const label = document.createElement("label"), tick = document.createElement("input");
      tick.type = "checkbox";
      tick.checked = chosen.get(analysis.id) ?? false;
      tick.addEventListener("change", () => { chosen.set(analysis.id, tick.checked); refresh(); renderCount(); });
      label.append(tick, ` ${analysisTitle(analysis)}`);
      return label;
    }));
  }

  /** Fills the form with a saved setup. What the scenario no longer has is left out. */
  function fill(setup: SweepSetup): void {
    const text = (value: number | undefined): string => value === undefined ? "" : String(value);
    const target = (from: SweepTarget): Target | null => {
      if (from.path !== undefined) return { subject: PATH, variable: from.path };
      const variable = subjects.find(subject => subject.id === from.object)?.variables.find(found => found.key === from.setting);
      return variable ? { subject: from.object!, variable: variable.id } : null;
    };
    const quantity = (of: string): Quantity => ({ of, formula: !takenNames().has(of) });
    choices = [];
    values = (setup.values ?? []).map(({ name, unit = "", formula }) => ({ name, unit, formula }));
    for (const from of setup.variables) {
      const own = from.object === undefined && from.path === undefined, found = own ? { subject: OWN, variable: "" } : target(from);
      if (!found) continue;
      choices.push({ ...found, name: from.name ?? sweepName(variableOf(found)?.label ?? "setting", takenNames()), unit: from.unit ?? "", spacing: from.values ? "list" : from.spacing ?? "linear",
        from: text(from.from ?? from.values?.[0]), to: text(from.to ?? from.values?.at(-1)), steps: text(from.steps ?? DEFAULT_STEPS), values: (from.values ?? []).join(", ") });
    }
    settings = (setup.settings ?? []).flatMap(from => { const found = target(from); return found ? [{ ...found, formula: from.formula }] : []; });
    constraints = (setup.constraints ?? []).map(({ of, min, max }) => ({ ...quantity(of), is: min === undefined ? max === undefined ? "true" : "max" : max === undefined ? "min" : min === max ? "equal" : "between", low: text(min ?? max), high: text(max) }));
    objectives = (setup.objectives ?? []).map(({ of, goal, target: value, weight }) => ({ ...quantity(of), goal, target: text(value), weight: text(weight ?? 1) }));
    for (const id of setup.analyses ?? []) chosen.set(id, true);
    if (setup.durationS !== undefined) input("sweep-duration").value = String(setup.durationS / 3600);
    select("sweep-sampling").value = setup.sampling ?? "grid";
    input("sweep-count").value = String(setup.runs ?? 200);
    input("sweep-seed").value = String(setup.seed ?? 1);
    element("sweep-random").hidden = setup.sampling !== "random";
  }
  const formKey = (mission: Mission): string => JSON.stringify([mission.name, mission.epochUnixS, mission.sweep]);

  /** Fills the form from the scenario, keeping what was entered while it still fits. */
  function prepare(): void {
    const mission = context.getMission();
    subjects = sweepSubjects(mission);
    const declared = mission.analyses ?? [];
    analyses = sweepAnalyses(mission);
    results = sweepResults(mission, analyses);
    const key = formKey(mission);
    if (key !== formFor) {
      formFor = key;
      chosen.clear();
      input("sweep-duration").value = String(Math.min(168, (mission.study?.durationS ?? 86400) / 3600));
      const first = declared.length ? declared[0]! : analyses.find(item => item.id === "sweep-contacts") ?? analyses[0];
      if (first && !mission.sweep?.analyses) chosen.set(first.id, true);
      fill(mission.sweep ?? { variables: [] });
      if (runs.length || stop) clear();
    }
    choices = choices.filter(choice => choice.subject === OWN || choice.subject === PATH || variableOf(choice));
    settings = settings.filter(row => row.subject === PATH || variableOf(row));
    if (!choices.length) {
      const selection = context.getSelection(), satellite = mission.satellites.find(item => item.id === selection.satelliteId);
      // Declared parameters first, then what is selected, then the first constellation.
      const ids = ["parameters", selection.kind === "satellite" ? satellite?.id : selection.kind === "station" ? selection.stationId : null, satellite?.groupId, ...mission.groups.map(item => item.id)];
      const subject = ids.map(id => subjects.find(item => item.id === id)).find(item => item !== undefined) ?? subjects[0];
      if (subject) {
        const inclination = subject.id === "parameters" ? undefined : subject.variables.find(item => item.label === "Inc");
        choices = [...new Set([subject.variables[0]!, inclination ?? subject.variables[1] ?? subject.variables[0]!])].map(variable => choiceFor(subject.id, variable));
      }
    }
    renderAll();
    renderAnalyses();
    renderCount();
  }

  function clear(): void {
    stop?.();
    stop = null;
    runs = [];
    outputs = [];
    swept = null;
    verdicts = new Map();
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
    const same = (mission: Mission): string => { const { view: _view, sweep: _sweep, ...rest } = sweepMission(mission, swept!.plan.axes, good.inputs, swept!.plan.points[good.index]!.set); return JSON.stringify(rest); };
    try { return same(context.getMission()) === same(swept.mission); } catch { return false; }
  }

  function pick(id: number | null): void {
    picked = id;
    element<HTMLButtonElement>("sweep-load").disabled = id === null;
    for (const row of element("sweep-table").querySelectorAll<HTMLElement>("tbody tr")) row.setAttribute("aria-selected", String(Number(row.dataset.run) === id));
  }

  const outputLabel = (item: SweepOutput): string => outputs.some(other => other.id !== item.id && other.label === item.label) ? `${item.analysis}: ${item.label}` : item.label;
  const isName = (of: string): boolean => /^[A-Za-z_]\w*$/.test(of);
  /** Axes besides the variables: the user's values, formulas aimed at, the score and the analyses' results. */
  const resultAxes = (): PlotAxis[] => [
    ...(swept!.setup.objectives?.length ? [{ id: "score", label: "Score", unit: "", input: false }] : []),
    ...(swept!.setup.objectives ?? []).flatMap((aim, k) => isName(aim.of) ? [] : [{ id: `objective:${k}`, label: aim.of, unit: "", input: false }]),
    ...(swept!.setup.values ?? []).map(value => ({ id: `value:${value.name}`, label: value.name, unit: value.unit ?? "", input: false })),
    ...outputs.map(result => ({ id: result.id, label: outputLabel(result), unit: result.unit, input: false })),
  ];
  /** A variable with one value is left out, unless they all are. */
  const inputAxes = (): PlotAxis[] => {
    const list = swept!.plan.axes.map((axis, k) => ({ id: axis.id, label: axis.label, unit: axis.unit, input: true, ticks: [...new Set(swept!.plan.points.map(point => point.inputs[k]!))].sort((a, b) => a - b) }));
    const vary = list.filter(axis => axis.ticks.length > 1);
    return vary.length ? vary : list;
  };
  const plotAxes = (): PlotAxis[] => [...inputAxes(), ...resultAxes().filter(axis => axisShown.get(axis.id))];
  const plotRows = (): PlotRow[] => {
    const show = select("sweep-show").value;
    return runs.filter(run => run.outputs.length).map(run => {
      const verdict = verdicts.get(run.index);
      return {
        id: run.index, out: show === "meets" ? !verdict?.meets : show === "pareto" && !verdict?.pareto,
        values: new Map<string, number | null>([
          ...swept!.plan.axes.map((axis, k) => [axis.id, run.inputs[k]!] as const), ...run.outputs.map(result => [result.id, result.value] as const),
          ...[...verdict?.values ?? []].map(([name, value]) => [`value:${name}`, value] as const), ...(verdict?.objectives ?? []).map((value, k) => [`objective:${k}`, value] as const),
          ["score", verdict?.score ?? null],
        ]),
      };
    });
  };

  function judge(): void {
    if (!swept) return;
    unjudged = "";
    try { const setup = { ...swept.setup, values: [], constraints: [], objectives: [], ...judging() }; verdicts = judgeSweep(swept.plan, setup, runs); swept.setup = setup; } catch (error) { unjudged = errorText(error); return; }
    const { constraints: limits = [], objectives: aims = [] } = swept.setup, show = select("sweep-show"), made = runs.filter(run => run.outputs.length);
    const [, meets, pareto] = show.options;
    // A first constraint or objective, or the last one gone, sets what is shown.
    if (meets!.disabled !== !limits.length) show.value = limits.length ? "meets" : "all";
    meets!.disabled = !limits.length;
    pareto!.disabled = !aims.length;
    if (show.selectedOptions[0]?.disabled) show.value = limits.length ? "meets" : "all";
    element("sweep-show-row").hidden = !limits.length && !aims.length;
    for (const [k, met] of element("sweep-constraints").querySelectorAll<HTMLElement>(".sweep-met").entries()) met.textContent = made.length ? `${made.filter(run => verdicts.get(run.index)?.constraints[k]).length} of ${made.length} meet it` : "";
  }

  function renderResults(finished: boolean): void {
    if (!swept) return;
    const seen = new Map(outputs.map(result => [result.id, result]));
    for (const run of runs) for (const result of run.outputs) if (!seen.has(result.id)) seen.set(result.id, result);
    outputs = [...seen.values()];
    const before = new Set(resultAxes().map(axis => axis.id));
    judge();
    const axes = resultAxes();
    if (finished || !axisShown.size) {
      // What the user asked about first, then results that differ between runs.
      const used = [...swept.setup.constraints ?? [], ...swept.setup.objectives ?? []].map(({ of }) => swept!.plan.results.find(result => result.name === of)?.id);
      const varies = (id: string): boolean => new Set(runs.flatMap(run => run.outputs.filter(result => result.id === id).map(result => result.value))).size > 1;
      const wanted = axes.filter(axis => used.includes(axis.id) || !outputs.some(result => result.id === axis.id)).map(axis => axis.id), best = outputs.filter(result => varies(result.id)).map(result => result.id);
      const first = new Set([...wanted, ...(best.length || wanted.length ? best : outputs.map(result => result.id)).filter(id => !wanted.includes(id)).slice(0, Math.max(0, SHOWN_RESULTS - wanted.length))]);
      axisShown = new Map(axes.map(axis => [axis.id, first.has(axis.id)]));
      if (finished && !sort && swept.setup.objectives?.length) sort = { id: "score", down: true };
    } else for (const axis of axes) if (!before.has(axis.id)) { axisShown.set(axis.id, true); if (axis.id === "score") sort = { id: "score", down: true }; }
    const rows = plotRows();
    element("sweep-output").hidden = rows.length === 0;
    if (!rows.length) return;
    plot.show(plotAxes(), rows);
    renderTable();
    element("sweep-axes").replaceChildren(...axes.map(axis => {
      const label = document.createElement("label"), tick = document.createElement("input");
      tick.type = "checkbox";
      tick.checked = axisShown.get(axis.id) ?? false;
      tick.addEventListener("change", () => { axisShown.set(axis.id, tick.checked); plot.show(plotAxes(), plotRows()); renderTable(); });
      label.append(tick, ` ${axis.label}`);
      return label;
    }));
  }

  function renderTable(): void {
    if (!swept) return;
    const columns = plot.axes(), table = element("sweep-table");
    const by = sort;
    // Runs with no value come last either way.
    const rows = [...plot.kept()].sort((a, b) => {
      const x = by ? a.values.get(by.id) ?? null : null, y = by ? b.values.get(by.id) ?? null : null;
      return (x === null || y === null ? Number(x === null) - Number(y === null) : (x - y) * (by!.down ? -1 : 1)) || a.id - b.id;
    });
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
      const verdict = verdicts.get(row.id);
      tr.classList.toggle("fails", verdict?.meets === false);
      for (const text of [`${verdict?.pareto ? "★ " : ""}${row.id + 1}`, ...columns.map(axis => { const number = row.values.get(axis.id); return number === null || number === undefined ? "none" : plotNumber(number); })]) {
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
    if (unjudged) { status(`Run again to use this setup. ${unjudged}`); return; }
    const good = runs.filter(run => run.outputs.length).length, bad = runs.filter(run => run.error);
    const failed = bad.length ? `; ${bad.length} failed (${bad[0]!.error})` : "";
    const limits = swept?.setup.constraints?.length, meets = runs.filter(run => verdicts.get(run.index)?.meets).length;
    status(`${kept < good ? `${kept} of ${good}` : good} runs${limits ? `; ${meets || "none"} meet${meets === 1 ? "s" : ""} the constraints` : ""}${failed}`);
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
    let job: { mission: Mission; plan: SweepPlan; setup: SweepSetup };
    try {
      const mission = context.getMission(), setup = setupOf();
      job = { mission, setup, plan: planSweep(mission, setup) };
    } catch (error) { status(errorText(error)); return; }
    const count = job.plan.points.length, progress = element<HTMLProgressElement>("sweep-progress");
    clear();
    swept = job;
    progress.hidden = false;
    progress.max = count;
    progress.value = 0;
    element("sweep-run").textContent = "Stop";
    status(`0 of ${count} runs`);
    const { axes, analyses: made, points } = job.plan;
    stop = runSweep({ mission: job.mission, axes, analyses: made, points, eop: getEarthOrientationModel().eop ?? null }, {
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
      context.commitMission(sweepMission(context.getMission(), swept.plan.axes, run.inputs, swept.plan.points[run.index]!.set),
        `Run ${run.index + 1}: ${swept.plan.axes.map((axis, k) => `${axis.label} ${plotNumber(run.inputs[k]!)}${axis.unit ? ` ${axis.unit}` : ""}`).join(", ")}`);
      element("sweep-modal").style.display = "none";
    } catch (error) { status(`Run not loaded: ${errorText(error)}`); }
  }

  /** Keeps the setup in the scenario, so it is in the file and there when the window opens again. */
  function save(): void {
    try {
      const mission = { ...context.getMission(), sweep: setupOf() };
      context.commitMission(mission, "Parameter sweep saved in the scenario");
      formFor = formKey(context.getMission());
      status("Setup saved in the scenario");
    } catch (error) { status(`Not saved: ${errorText(error)}`); }
  }

  /** Adds a row to a part of the form and goes to its first field. */
  const adds = (button: string, part: string, add: () => void): void => element(button).addEventListener("click", () => {
    add();
    renderAll();
    judgeAgain();
    element(part).lastElementChild?.querySelector<HTMLElement>("input, select")?.focus();
  }, { signal });
  adds("sweep-add", "sweep-rows", () => {
    const taken = takenSettings(), last = subjects.find(subject => subject.id === choices.at(-1)?.subject);
    const subject = [last, ...subjects].find(found => found?.variables.some(variable => !taken.has(variable.id)));
    choices.push(subject ? choiceFor(subject.id, subject.variables.find(variable => !taken.has(variable.id))!)
      : { subject: OWN, variable: "", name: sweepName("x", takenNames()), unit: "", spacing: "linear", from: "0", to: "1", steps: String(DEFAULT_STEPS), values: "" });
  });
  adds("sweep-add-value", "sweep-values", () => { values.push({ name: sweepName("value", takenNames()), unit: "", formula: choices[0]!.name }); });
  adds("sweep-add-setting", "sweep-settings", () => {
    const taken = takenSettings(), subject = subjects.find(found => found.variables.some(variable => !taken.has(variable.id)));
    const variable = subject?.variables.find(found => !taken.has(found.id));
    settings.push({ subject: subject?.id ?? PATH, variable: variable?.id ?? "", formula: variable?.current != null ? String(variable.current) : "" });
  });
  /** A quantity to start from: a result no other row uses, or a variable. */
  const fresh = (rows: readonly Quantity[]): Quantity => ({ of: (chosenResults().find(result => !rows.some(row => row.of === result.name)) ?? choices[0]!).name, formula: false });
  adds("sweep-add-constraint", "sweep-constraints", () => { constraints.push({ ...fresh(constraints), is: "min", low: "0", high: "" }); });
  adds("sweep-add-objective", "sweep-objectives", () => { objectives.push({ ...fresh(objectives), goal: "max", target: "", weight: "1" }); });
  select("sweep-sampling").addEventListener("change", () => { element("sweep-random").hidden = select("sweep-sampling").value !== "random"; renderRows(); renderCount(); }, { signal });
  for (const id of ["sweep-count", "sweep-seed"]) element(id).addEventListener("input", renderCount, { signal });
  select("sweep-show").addEventListener("change", () => { if (swept) { plot.show(plotAxes(), plotRows()); renderTable(); } }, { signal });
  element("sweep-save").addEventListener("click", save, { signal });
  element("sweep-duration").addEventListener("input", renderCount, { signal });
  element("sweep-run").addEventListener("click", start, { signal });
  element("sweep-load").addEventListener("click", load, { signal });
  element("sweep-csv").addEventListener("click", () => { if (swept) download("sweep.csv", sweepPlanCsv(swept.plan, swept.setup, runs), "text/csv"); }, { signal });
  signal.addEventListener("abort", () => stop?.(), { once: true });
  context.registerAction("open-sweep", () => {
    prepare();
    if (!subjects.length) { context.report("Add a satellite or ground target first"); return; }
    openModal("sweep-modal");
    if (runs.length && !stop) renderResults(false);
  });
}
