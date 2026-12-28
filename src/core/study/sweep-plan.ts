// Matches a sweep's setup (sweep-setup.ts) to a scenario, works out which runs to make, and
// judges them: values of the user's own, constraints met, score and Pareto front.
import type { CompiledExpression } from "../sensors/expression.ts";
import type { Mission } from "../types.ts";
import { analysisFigures, analysisTitle, DEFAULT_STUDY_DURATION_S } from "./study-runner.ts";
import type { StudyAnalysis } from "./study.ts";
import { builtInSweepAnalyses, MAX_SWEEP_RUNS, sweepInputs, sweepPathVariable, sweepSize, sweepSubjects, sweepValues, type SweepAxis, type SweepPoint, type SweepRun, type SweepSubject, type SweepVariable } from "./sweep.ts";
import { sweepFormula, sweepName, validateSweepSetup, type SweepConstraint, type SweepSetup, type SweepSetupVariable, type SweepTarget } from "./sweep-setup.ts";

/** Combinations looked at when constraints on the variables rule some out before they run. */
export const MAX_SWEEP_COMBINATIONS = 100_000;
const DEFAULT_RANDOM_RUNS = 200;

/** A figure an analysis reports, with the name formulas use for it. */
export interface SweepResult {
  readonly name: string;
  /** The id its value has in a run's outputs. */
  readonly id: string;
  readonly analysisId: string;
  readonly analysis: string;
  readonly label: string;
  readonly unit: string;
}

export interface SweepPlan {
  readonly axes: readonly SweepAxis[];
  readonly analyses: readonly StudyAnalysis[];
  readonly results: readonly SweepResult[];
  readonly points: readonly SweepPoint[];
  /** Combinations left out because they break a constraint on the variables. */
  readonly ruledOut: number;
}

/** What a run comes to. */
export interface SweepVerdict {
  /** The user's own values, by name. */
  readonly values: ReadonlyMap<string, number | null>;
  /** Whether each constraint is met, in order. */
  readonly constraints: readonly boolean[];
  /** The run was made and meets every constraint. */
  readonly meets: boolean;
  /** Each objective's quantity, in order. */
  readonly objectives: readonly (number | null)[];
  /** 0 to 100 against the other runs that meet the constraints; null without objectives. */
  readonly score: number | null;
  /** No other run that meets the constraints is at least as good in every objective and better in one. */
  readonly pareto: boolean;
}

/** The analyses a sweep of this scenario can run: its own, then the built-in ones. */
export function sweepAnalyses(mission: Mission, durationS = mission.study?.durationS ?? DEFAULT_STUDY_DURATION_S): readonly StudyAnalysis[] {
  return [...(mission.analyses ?? []), ...builtInSweepAnalyses(mission, Math.min(7 * 86400, durationS))];
}

/** Every result the analyses give, named for formulas: coverage_time_covered, sensor_contacts_windows. */
export function sweepResults(mission: Mission, analyses: readonly StudyAnalysis[]): readonly SweepResult[] {
  const taken = new Set<string>();
  return analyses.flatMap(analysis => analysisFigures(mission, analysis).map(({ label, unit }) => {
    const name = sweepName(`${analysis.id.replace(/^sweep-/, "")} ${label}`, taken);
    taken.add(name);
    return { name, id: `${analysis.id}/${label}`, analysisId: analysis.id, analysis: analysisTitle(analysis), label, unit };
  }));
}

/** The setting a sweep's variable or formula sets, with its object's name. */
export function sweepTarget(mission: Mission, target: SweepTarget, subjects = sweepSubjects(mission)): { readonly variable: SweepVariable; readonly object: string } {
  if (target.path !== undefined) return { variable: sweepPathVariable(mission, target.path), object: "" };
  const subject = subjects.find(item => item.id === target.object);
  if (!subject) throw new RangeError(`${target.object} has nothing to vary in this scenario`);
  const variable = subject.variables.find(item => item.key === target.setting);
  if (!variable) throw new RangeError(`${subject.name} has no ${target.setting}; it has ${subject.variables.map(item => item.key).join(", ")}`);
  return { variable, object: subject.name };
}

function axesOf(mission: Mission, setup: SweepSetup, subjects: readonly SweepSubject[]): readonly SweepAxis[] {
  const found = setup.variables.map(item => item.object === undefined && item.path === undefined ? null : sweepTarget(mission, item, subjects));
  const taken = new Set([...setup.variables.flatMap(item => item.name ?? []), ...(setup.values ?? []).map(item => item.name)]);
  return setup.variables.map((item, k) => {
    const target = found[k], variable = target?.variable;
    const label = !variable ? item.name! : target.object && found.some((other, j) => j !== k && other?.variable.label === variable.label) ? `${target.object} ${variable.label}` : variable.label;
    const name = item.name ?? sweepName(label, taken);
    taken.add(name);
    try { return { id: variable?.id ?? `user:${name}`, name, label, unit: variable?.unit ?? item.unit ?? "", paths: variable?.paths ?? [], scale: variable?.scale ?? 1, values: valuesOf(item, variable) }; }
    catch (error) { throw new RangeError(`${label}: ${(error as Error).message}`); }
  });
}

function valuesOf(item: SweepSetupVariable, variable: SweepVariable | undefined): readonly number[] {
  if (item.values) {
    const wrong = variable?.choices && item.values.find(value => !variable.choices!.some(choice => Math.abs(choice - value) < 1e-9));
    if (wrong !== undefined) throw new RangeError(`${wrong} is not one of its choices`);
    return [...new Set(item.values)];
  }
  return sweepValues(variable ?? {}, item.from!, item.to!, item.steps ?? 5, item.spacing);
}

interface Formulas {
  /** Fills in the user's values from the variables and, when given, the results. */
  work(inputs: readonly number[], results?: ReadonlyMap<string, number | null>): ArrayLike<number>;
  read(name: string): number;
  /** Whether a formula can be worked out before the run. */
  early(formula: CompiledExpression): boolean;
  compile(source: string, where: string): CompiledExpression;
}

/** The names of a sweep and the user's values in an order that works each out after what it uses. */
function formulas(variables: readonly string[], results: readonly SweepResult[], setup: SweepSetup, unchosen: readonly SweepResult[] = []): Formulas {
  const values = setup.values ?? [];
  const names = [...variables, ...values.map(item => item.name), ...results.map(item => item.name)];
  const twice = names.find((name, k) => names.indexOf(name) !== k);
  if (twice) throw new RangeError(`Two things are named ${twice}`);
  const compile = (source: string, where: string): CompiledExpression => {
    try { return sweepFormula(source, names, where); } catch (error) {
      const missing = unchosen.find(item => (error as Error).message.includes(`"${item.name}"`));
      throw missing ? new RangeError(`${where} uses ${missing.name}: choose the analysis ${missing.analysis}`) : error;
    }
  };
  const compiled = new Map(values.map(item => [item.name, compile(item.formula, item.name)]));
  const order: string[] = [], state = new Map<string, "open" | "done">(), late = new Set(results.map(item => item.name));
  const visit = (name: string): void => {
    const formula = compiled.get(name);
    if (!formula || state.get(name) === "done") return;
    if (state.get(name) === "open") throw new RangeError(`${name} depends on itself`);
    state.set(name, "open");
    formula.variables.forEach(visit);
    if (formula.variables.some(item => late.has(item))) late.add(name);
    state.set(name, "done");
    order.push(name);
  };
  values.forEach(item => visit(item.name));
  const slot = new Map(names.map((name, k) => [name, k])), at = new Float64Array(names.length);
  return {
    work(inputs, outputs) {
      at.fill(NaN);
      inputs.forEach((value, k) => { at[k] = value; });
      for (const item of results) at[slot.get(item.name)!] = outputs?.get(item.id) ?? NaN;
      for (const name of order) at[slot.get(name)!] = compiled.get(name)!.evaluate(at);
      return at;
    },
    read: name => at[slot.get(name)!]!,
    early: formula => !formula.variables.some(name => late.has(name)),
    compile,
  };
}

const holds = (value: number, { min, max }: SweepConstraint): boolean => {
  // Room for rounding, so 0.1 + 0.2 meets a limit of 0.3.
  const slack = (limit: number): number => 1e-9 * Math.max(1, Math.abs(limit));
  if (!Number.isFinite(value)) return false;
  if (min === undefined && max === undefined) return value !== 0;
  return (min === undefined || value >= min - slack(min)) && (max === undefined || value <= max + slack(max));
};

/** A repeatable stream of numbers from 0 to 1 (mulberry32). */
function randomNumbers(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `count` value sets that spread evenly over every variable's range (a Latin hypercube). */
function randomInputs(setup: SweepSetup, variables: readonly (SweepVariable | null)[], count: number, random: () => number): number[][] {
  const columns = setup.variables.map((item, k) => {
    const variable = variables[k], order = Array.from({ length: count }, (_, i) => i);
    for (let i = count - 1; i > 0; i -= 1) { const j = Math.floor(random() * (i + 1)); [order[i], order[j]] = [order[j]!, order[i]!]; }
    const shares = order.map(i => (i + random()) / count);
    const from = item.from!, to = item.to!, low = Math.min(from, to), high = Math.max(from, to);
    let list = item.values ?? variable?.choices?.filter(value => value >= low - 1e-9 && value <= high + 1e-9);
    if (!list && variable?.multipleOf) {
      const step = variable.multipleOf, first = Math.max(step === 1 ? 0 : 1, Math.ceil(low / step - 1e-9)), last = Math.floor(high / step + 1e-9);
      list = Array.from({ length: Math.max(1, last - first + 1) }, (_, i) => (first + i) * step);
    }
    if (list) return shares.map(share => list[Math.min(list.length - 1, Math.floor(share * list.length))]!);
    return shares.map(share => Number((item.spacing === "log" ? from * (to / from) ** share : from + (to - from) * share).toPrecision(6)));
  });
  return Array.from({ length: count }, (_, i) => columns.map(column => column[i]!));
}

/** Matches a setup to the scenario and lists the runs to make. Throws with what to correct. `subjects` saves finding them again. */
export function planSweep(mission: Mission, setup: SweepSetup, subjects: readonly SweepSubject[] = sweepSubjects(mission)): SweepPlan {
  validateSweepSetup(setup);
  if (!setup.variables.length) throw new RangeError("Add a variable");
  const axes = axesOf(mission, setup, subjects), offered = sweepAnalyses(mission, setup.durationS);
  const unknown = setup.analyses?.find(id => !offered.some(item => item.id === id));
  if (unknown) throw new RangeError(`No analysis ${unknown} in this scenario`);
  const analyses = offered.filter(item => setup.analyses?.includes(item.id));
  // Named among all the analyses, so choosing another one renames nothing.
  const named = sweepResults(mission, offered), chosen = (item: SweepResult): boolean => analyses.some(analysis => analysis.id === item.analysisId);
  const results = named.filter(chosen), tool = formulas(axes.map(axis => axis.name!), results, setup, named.filter(item => !chosen(item)));

  // Two variables can name one value, such as a parameter and the constellation setting behind it.
  const owner = new Map<string, string>();
  const claim = (paths: readonly string[], label: string): void => {
    for (const path of paths) {
      if (owner.has(path)) throw new RangeError(owner.get(path) === label ? `${label} is set twice` : `${owner.get(path)} and ${label} set the same value`);
      owner.set(path, label);
    }
  };
  for (const axis of axes) claim(axis.paths, axis.label);
  const settings = (setup.settings ?? []).map(item => {
    const { variable, object } = sweepTarget(mission, item, subjects), label = object ? `${object} ${variable.label}` : variable.label;
    claim(variable.paths, label);
    const formula = tool.compile(item.formula, label);
    if (!tool.early(formula)) throw new RangeError(`${label} can only follow variables, not results`);
    return { variable, label, formula };
  });
  const constraints = (setup.constraints ?? []).map((item, k) => ({ item, formula: tool.compile(item.of, `Constraint ${k + 1}`) }));
  (setup.objectives ?? []).forEach((item, k) => tool.compile(item.of, `Objective ${k + 1}`));

  const early = constraints.filter(item => tool.early(item.formula));
  const allowed = (inputs: readonly number[]): boolean => { if (!early.length) return true; const at = tool.work(inputs); return early.every(({ item, formula }) => holds(formula.evaluate(at), item)); };
  let kept: (readonly number[])[] = [], ruledOut = 0;
  if (setup.sampling === "random") {
    const count = setup.runs ?? DEFAULT_RANDOM_RUNS;
    if (count > MAX_SWEEP_RUNS) throw new RangeError(`${count.toLocaleString("en")} runs; the most is ${MAX_SWEEP_RUNS.toLocaleString("en")}`);
    const variables = setup.variables.map(item => item.object === undefined && item.path === undefined ? null : sweepTarget(mission, item, subjects).variable);
    const random = randomNumbers(setup.seed ?? 1), seen = new Set<string>();
    // More rounds make up for what the constraints rule out, and for repeats among whole numbers.
    for (let round = 0; round < 50 && kept.length < count; round += 1) {
      for (const inputs of randomInputs(setup, variables, count, random)) {
        const key = inputs.join();
        if (seen.has(key) || kept.length === count) continue;
        seen.add(key);
        if (allowed(inputs)) kept.push(inputs); else ruledOut += 1;
      }
    }
  } else {
    const size = sweepSize(axes);
    const over = (count: number): never => { throw new RangeError(`${count.toLocaleString("en")} runs; the most is ${MAX_SWEEP_RUNS.toLocaleString("en")}. Take fewer steps or a random sample`); };
    if (size > (early.length ? MAX_SWEEP_COMBINATIONS : MAX_SWEEP_RUNS)) over(size);
    for (let index = 0; index < size; index += 1) { const inputs = sweepInputs(axes, index); if (allowed(inputs)) kept.push(inputs); else ruledOut += 1; }
    if (kept.length > MAX_SWEEP_RUNS) over(kept.length);
  }
  if (!kept.length) throw new RangeError("No combination of the variables meets the constraints");
  const points = kept.map((inputs): SweepPoint => {
    if (!settings.length) return { inputs };
    const at = tool.work(inputs);
    return { inputs, set: settings.flatMap(({ variable, label, formula }) => {
      const value = formula.evaluate(at);
      if (!Number.isFinite(value)) throw new RangeError(`${label}: the formula gives no number for ${axes.map((axis, k) => `${axis.name} = ${inputs[k]}`).join(", ")}`);
      const tidy = Number(value.toPrecision(12));
      return variable.paths.map(path => [path, tidy * variable.scale] as const);
    }) };
  });
  return { axes, analyses, results, points, ruledOut };
}

/** Works out each run's values, constraints, score and place on the Pareto front, by run index. */
export function judgeSweep(plan: Pick<SweepPlan, "axes" | "results">, setup: SweepSetup, runs: readonly SweepRun[]): ReadonlyMap<number, SweepVerdict> {
  const tool = formulas(plan.axes.map((axis, k) => axis.name ?? sweepName(`${axis.label} ${k}`)), plan.results, setup);
  const constraints = (setup.constraints ?? []).map((item, k) => ({ item, formula: tool.compile(item.of, `Constraint ${k + 1}`) }));
  const objectives = (setup.objectives ?? []).map((item, k) => ({ ...item, formula: tool.compile(item.of, `Objective ${k + 1}`) }));
  const number = (value: number): number | null => Number.isFinite(value) ? value : null;
  const first = runs.map(run => {
    const at = tool.work(run.inputs, new Map(run.outputs.map(item => [item.id, item.value])));
    const met = constraints.map(({ item, formula }) => holds(formula.evaluate(at), item));
    return {
      run, met, meets: run.outputs.length > 0 && met.every(Boolean),
      values: new Map((setup.values ?? []).map(item => [item.name, number(tool.read(item.name))])),
      quantities: objectives.map(item => number(item.formula.evaluate(at))),
    };
  });
  // Every objective as a cost, less being better.
  const ranked = first.filter(item => objectives.length && item.meets && item.quantities.every(value => value !== null))
    .map(item => ({ index: item.run.index, costs: objectives.map(({ goal, target }, k) => goal === "min" ? item.quantities[k]! : goal === "max" ? -item.quantities[k]! : Math.abs(item.quantities[k]! - target!)) }));
  const best = objectives.map((_, k) => ranked.reduce((least, item) => Math.min(least, item.costs[k]!), Infinity));
  const worst = objectives.map((_, k) => ranked.reduce((most, item) => Math.max(most, item.costs[k]!), -Infinity));
  const weight = objectives.reduce((sum, item) => sum + (item.weight ?? 1), 0);
  const scores = new Map(ranked.map(({ index, costs }) => [index, 100 * costs.reduce((sum, cost, k) => sum + (objectives[k]!.weight ?? 1) * (worst[k] === best[k] ? 1 : (worst[k]! - cost) / (worst[k]! - best[k]!)), 0) / weight]));
  const beats = (a: readonly number[], b: readonly number[]): boolean => a.every((cost, k) => cost <= b[k]!) && a.some((cost, k) => cost < b[k]!);
  const front = new Set(ranked.filter(item => !ranked.some(other => beats(other.costs, item.costs))).map(item => item.index));
  return new Map(first.map(({ run, met, meets, values, quantities }) => [run.index, { values, constraints: met, meets, objectives: quantities, score: scores.get(run.index) ?? null, pareto: front.has(run.index) }]));
}

/** Every run as a table: variables, results, the user's values, and how it was judged. */
export function sweepPlanCsv(plan: Pick<SweepPlan, "axes" | "results">, setup: SweepSetup, runs: readonly SweepRun[]): string {
  const quote = (value: string): string => /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  const named = (label: string, unit: string | undefined): string => unit ? `${label} (${unit})` : label;
  const verdicts = judgeSweep(plan, setup, runs), values = setup.values ?? [], judged = Boolean(setup.constraints?.length), scored = Boolean(setup.objectives?.length);
  const given = new Set(runs.flatMap(run => run.outputs.map(item => item.id))), outputs = plan.results.filter(item => given.has(item.id));
  const lines = [["Run", ...plan.axes.map(axis => named(axis.label, axis.unit)), ...outputs.map(item => named(`${item.analysis}: ${item.label}`, item.unit)), ...values.map(item => named(item.name, item.unit)),
    ...(judged ? ["Meets constraints"] : []), ...(scored ? ["Score", "Pareto front"] : []), "Error"]];
  for (const run of [...runs].sort((a, b) => a.index - b.index)) {
    const verdict = verdicts.get(run.index)!, found = new Map(run.outputs.map(item => [item.id, item.value]));
    const cell = (value: number | null | undefined): string => String(value ?? "");
    lines.push([String(run.index + 1), ...run.inputs.map(String), ...outputs.map(item => cell(found.get(item.id))), ...values.map(item => cell(verdict.values.get(item.name))),
      ...(judged ? [verdict.meets ? "yes" : "no"] : []), ...(scored ? [cell(verdict.score === null ? null : Number(verdict.score.toFixed(2))), verdict.pareto ? "yes" : "no"] : []), run.error ?? ""]);
  }
  return lines.map(line => line.map(quote).join(",")).join("\n");
}
