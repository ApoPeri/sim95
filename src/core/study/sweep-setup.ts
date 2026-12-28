// How a parameter sweep is written in a scenario file (`sweep`): what varies, values worked out
// from it by formula, what a run must meet, and what makes one run better than another. Only the
// shape is checked here, so a scenario still opens when the sweep names something since deleted;
// sweep-plan.ts matches it to the scenario when it runs.
import { compileExpression, EXPRESSION_CONSTANTS, EXPRESSION_FUNCTIONS, type CompiledExpression } from "../sensors/expression.ts";

/** Where a setting is: something the Parameter Sweep window lists, or any number in the file. */
export interface SweepTarget {
  /** Id of a constellation, satellite or site, or "parameters" for the study's own parameters. */
  readonly object?: string;
  /** The setting on `object`, such as "altitude", "inc" or a parameter's id. */
  readonly setting?: string;
  /** Any number in the scenario, by the path a case would use. Paths ending in Rad are in degrees. */
  readonly path?: string;
}

/**
 * Something that varies. With an `object` and `setting`, or a `path`, it sets the scenario
 * directly. With neither it is a variable of your own, which does nothing until a formula uses it.
 * Give `values`, or `from` and `to`.
 */
export interface SweepSetupVariable extends SweepTarget {
  /** What formulas call it. Needed for a variable of your own; otherwise made from the setting. */
  readonly name?: string;
  /** Unit label of a variable of your own. */
  readonly unit?: string;
  readonly from?: number;
  readonly to?: number;
  /** How many values from `from` to `to` (default 5). A random sample ignores it. */
  readonly steps?: number;
  /** "log" spaces the values by equal ratios. Default "linear". */
  readonly spacing?: "linear" | "log";
  readonly values?: readonly number[];
}

/** A value of your own, worked out for each run from variables, results and other values. */
export interface SweepValue {
  readonly name: string;
  readonly unit?: string;
  readonly formula: string;
}

/** A setting of the scenario that follows a formula instead of varying by itself. */
export interface SweepSetting extends SweepTarget {
  /** Uses variables, and values that need no results. In the setting's own units. */
  readonly formula: string;
}

/** What a run must meet: `of` within `min` and `max`, or, with neither, `of` true. */
export interface SweepConstraint {
  /** A variable, value or result by name, or a formula of them. */
  readonly of: string;
  readonly min?: number;
  readonly max?: number;
}

/** What makes a run better. */
export interface SweepObjective {
  /** A variable, value or result by name, or a formula of them. */
  readonly of: string;
  readonly goal: "min" | "max" | "target";
  /** The value to come close to, for the goal "target". */
  readonly target?: number;
  /** Share of the score, relative to the other objectives. Default 1. */
  readonly weight?: number;
}

export interface SweepSetup {
  readonly variables: readonly SweepSetupVariable[];
  readonly values?: readonly SweepValue[];
  readonly settings?: readonly SweepSetting[];
  readonly constraints?: readonly SweepConstraint[];
  readonly objectives?: readonly SweepObjective[];
  /** Ids of declared analyses, or "sweep-contacts", "sweep-coverage", "sweep-sensor-coverage", "sweep-sensor-contacts". */
  readonly analyses?: readonly string[];
  /** Span of the four built-in analyses. Default: the study's span. */
  readonly durationS?: number;
  /** "grid" (the default) runs every combination; "random" spreads `runs` runs over the ranges. */
  readonly sampling?: "grid" | "random";
  /** Size of a random sample (default 200). */
  readonly runs?: number;
  /** Another whole number gives another random sample (default 1). */
  readonly seed?: number;
}

export const MAX_SWEEP_VARIABLES = 12;
export const MAX_SWEEP_FORMULAS = 32;

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const reserved = (name: string): boolean => name === "let" || name === "const" || Object.hasOwn(EXPRESSION_FUNCTIONS, name) || Object.hasOwn(EXPRESSION_CONSTANTS, name);

export function checkSweepName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !NAME.test(name)) throw new RangeError(`${name ? `"${String(name)}"` : "A variable or value"} needs a name of letters, digits and _, not starting with a digit`);
  if (reserved(name)) throw new RangeError(`"${name}" is a function or constant; choose another name`);
}

/** A name for formulas from a label, different from those `taken`: "Mean revisit gap" gives mean_revisit_gap. */
export function sweepName(label: string, taken: ReadonlySet<string> = new Set()): string {
  let base = label.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 56) || "x";
  if (/^\d/.test(base)) base = `x${base}`;
  if (reserved(base)) base += "_";
  let name = base;
  for (let k = 2; taken.has(name); k += 1) name = `${base}_${k}`;
  return name;
}

/** Compiles a formula, naming `where` in what goes wrong. */
export function sweepFormula(source: string, names: readonly string[], where: string): CompiledExpression {
  if (typeof source !== "string" || !source.trim()) throw new RangeError(`${where}: enter a formula`);
  try { return compileExpression(source, names); } catch (error) {
    // A one-line formula needs no line number.
    throw new RangeError(`${where}: ${(error instanceof Error ? error.message : String(error)).replace(/ \(line 1, column \d+\)$/, "")}`);
  }
}

export function validateSweepSetup(setup: SweepSetup): void {
  const list = (value: unknown, name: string, most: number): readonly Record<string, unknown>[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > most || value.some(item => !item || typeof item !== "object" || Array.isArray(item))) throw new RangeError(`sweep.${name} must be an array of at most ${most} objects`);
    return value as Record<string, unknown>[];
  };
  const number = (value: unknown, name: string): void => { if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) throw new RangeError(`${name} must be a number`); };
  const text = (value: unknown, name: string, most = 8000): void => { if (value !== undefined && (typeof value !== "string" || value.length > most)) throw new RangeError(`${name} must be text of at most ${most} characters`); };
  const needed = (value: unknown, name: string): void => { if (value === undefined) throw new RangeError(`${name} is missing`); text(value, name); };
  const word = (value: unknown, name: string, words: readonly string[]): void => { if (value !== undefined && !words.includes(value as string)) throw new RangeError(`${name} must be ${words.join(" or ")}`); };
  const target = (item: Record<string, unknown>, where: string): void => {
    for (const key of ["object", "setting", "path"]) text(item[key], `${where} ${key}`, 500);
    if ((item.object === undefined) !== (item.setting === undefined)) throw new RangeError(`${where} needs both object and setting`);
    if (item.object !== undefined && item.path !== undefined) throw new RangeError(`${where} takes object and setting, or path, not both`);
  };
  if (!setup || typeof setup !== "object" || Array.isArray(setup)) throw new RangeError("sweep must be an object");
  if (!Array.isArray(setup.variables)) throw new RangeError("sweep.variables must be an array");
  const names = new Set<string>();
  const claim = (name: unknown): void => { checkSweepName(name); if (names.has(name)) throw new RangeError(`sweep: two are named ${name}`); names.add(name); };
  for (const [k, item] of list(setup.variables, "variables", MAX_SWEEP_VARIABLES).entries()) {
    const where = `sweep variable ${typeof item.name === "string" ? item.name : k + 1}`;
    target(item, where);
    if (item.name !== undefined || (item.object === undefined && item.path === undefined)) claim(item.name);
    text(item.unit, `${where} unit`, 40);
    for (const key of ["from", "to", "steps"]) number(item[key], `${where} ${key}`);
    word(item.spacing, `${where} spacing`, ["linear", "log"]);
    if (item.values !== undefined) {
      if (!Array.isArray(item.values) || !item.values.length || item.values.length > 50 || !item.values.every(Number.isFinite)) throw new RangeError(`${where} values must list 1 to 50 numbers`);
    } else if (item.from === undefined || item.to === undefined) throw new RangeError(`${where} needs values, or from and to`);
  }
  for (const item of list(setup.values, "values", MAX_SWEEP_FORMULAS)) {
    claim(item.name);
    text(item.unit, `sweep value ${item.name} unit`, 40);
    needed(item.formula, `sweep value ${item.name} formula`);
  }
  for (const [k, item] of list(setup.settings, "settings", MAX_SWEEP_FORMULAS).entries()) {
    const where = `sweep setting ${k + 1}`;
    target(item, where);
    if (item.object === undefined && item.path === undefined) throw new RangeError(`${where} needs object and setting, or path`);
    needed(item.formula, `${where} formula`);
  }
  for (const [k, item] of list(setup.constraints, "constraints", MAX_SWEEP_FORMULAS).entries()) {
    needed(item.of, `sweep constraint ${k + 1} of`);
    number(item.min, `sweep constraint ${k + 1} min`);
    number(item.max, `sweep constraint ${k + 1} max`);
    if (typeof item.min === "number" && typeof item.max === "number" && item.min > item.max) throw new RangeError(`sweep constraint ${k + 1}: min is above max`);
  }
  for (const [k, item] of list(setup.objectives, "objectives", MAX_SWEEP_FORMULAS).entries()) {
    const where = `sweep objective ${k + 1}`;
    needed(item.of, `${where} of`);
    if (item.goal === undefined) throw new RangeError(`${where} goal is missing`);
    word(item.goal, `${where} goal`, ["min", "max", "target"]);
    number(item.target, `${where} target`);
    if (item.goal === "target" && item.target === undefined) throw new RangeError(`${where} needs a target`);
    number(item.weight, `${where} weight`);
    if (typeof item.weight === "number" && item.weight <= 0) throw new RangeError(`${where} weight must be above 0`);
  }
  if (setup.analyses !== undefined && (!Array.isArray(setup.analyses) || setup.analyses.length > 80 || setup.analyses.some(id => typeof id !== "string"))) throw new RangeError("sweep.analyses must be an array of analysis ids");
  number(setup.durationS, "sweep.durationS");
  if (setup.durationS !== undefined && (setup.durationS < 1 || setup.durationS > 7 * 86400)) throw new RangeError("sweep.durationS must be 1 to 604800");
  word(setup.sampling, "sweep.sampling", ["grid", "random"]);
  for (const key of ["runs", "seed"] as const) if (setup[key] !== undefined && !(Number.isInteger(setup[key]) && setup[key] >= 1)) throw new RangeError(`sweep.${key} must be a whole number from 1`);
}
