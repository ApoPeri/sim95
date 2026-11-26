// The "metric" analysis: a formula over named geometric quantities, sampled through the study
// window. It answers questions no built-in analysis was written for, from the scenario file
// alone, for example:
//
//   { "kind": "metric", "id": "close", "name": "Inspector within 5 km of the target",
//     "quantities": { "r": { "of": "range", "from": "inspector", "to": "target" } },
//     "expression": "r / 1000", "unit": "km", "condition": "r < 5000" }
//
// `expression` gives the value tracked (min, max, mean, and a time series); `condition`, when
// present, gives the intervals where it holds (fraction of time, count, longest, longest gap).
// Both use the sandboxed expression language in expression.ts, with each quantity name and
// `t` (seconds after the scenario epoch) as variables.
import { compileExpression, ExpressionError, type CompiledExpression } from "../sensors/expression.ts";

/** Quantities between two objects. `from` and `to` are asset ids, or "earth" / "moon" (their centres). */
export const METRIC_PAIR_QUANTITIES = ["range", "rangeRate", "lineOfSight", "elevation", "azimuth", "routeLatency", "routeHops"] as const;
/** Quantities of one object, named by `asset`. */
export const METRIC_SINGLE_QUANTITIES = ["altitude", "speed", "latitude", "longitude", "sunlit", "moonRange"] as const;
export const METRIC_QUANTITY_KINDS = [...METRIC_PAIR_QUANTITIES, ...METRIC_SINGLE_QUANTITIES] as const;
export type MetricQuantityKind = typeof METRIC_QUANTITY_KINDS[number];

/**
 * One named input to the formula. Units: m, m/s, radians; lineOfSight is 1 or 0 (Earth and Moon
 * block); sunlit is the lit fraction 0..1 (Earth and Moon shadow); elevation and azimuth are
 * seen from `from`, which must be a ground site or mover. routeLatency (s) and routeHops are the
 * fastest route between two nodes through the live network as drawn (constellation crosslinks,
 * ground and mobile links, links between constellations), and Infinity when there is none.
 */
export interface MetricQuantity {
  readonly of: MetricQuantityKind;
  readonly from?: string;
  readonly to?: string;
  readonly asset?: string;
}

export interface MetricFields {
  /** Inputs by variable name (letters, digits, _; not "t"). */
  readonly quantities: { readonly [name: string]: MetricQuantity };
  /** The value tracked, e.g. "r / 1000". */
  readonly expression: string;
  /** Unit label for the expression's value, e.g. "km". */
  readonly unit?: string;
  /** Optional test, e.g. "r < 5000 && los"; non-zero means true. */
  readonly condition?: string;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const METRIC_MAX_QUANTITIES = 32;

export interface CompiledMetric {
  readonly names: readonly string[];
  readonly expression: CompiledExpression;
  readonly condition: CompiledExpression | null;
}

/** Variable order for evaluation: each quantity in `names` order, then t. */
export function compileMetric(metric: MetricFields, where = "metric"): CompiledMetric {
  const names = Object.keys(metric.quantities);
  const variables = [...names, "t"];
  const compile = (source: string, field: string): CompiledExpression => {
    try { return compileExpression(source, variables); } catch (error) {
      const detail = error instanceof ExpressionError ? error.message : String(error);
      throw new RangeError(`${where} ${field}: ${detail}`);
    }
  };
  return {
    names,
    expression: compile(metric.expression, "expression"),
    condition: metric.condition === undefined ? null : compile(metric.condition, "condition"),
  };
}

/**
 * Checks a metric analysis against the scenario. `sites` are ids that have a ground position
 * (stations and movers); `objects` are every asset id.
 */
export function validateMetric(metric: MetricFields, objects: ReadonlySet<string>, sites: ReadonlySet<string>, where: string): void {
  const quantities = metric.quantities;
  if (typeof quantities !== "object" || quantities === null || Array.isArray(quantities)) throw new RangeError(`${where} needs a quantities object`);
  const names = Object.keys(quantities);
  if (names.length === 0 || names.length > METRIC_MAX_QUANTITIES) throw new RangeError(`${where} needs 1 to ${METRIC_MAX_QUANTITIES} quantities`);
  const known = (id: unknown, field: string, bodies: boolean): void => {
    if (typeof id !== "string" || !(objects.has(id) || (bodies && (id === "earth" || id === "moon")))) {
      throw new RangeError(`${field} must name an asset${bodies ? ', "earth" or "moon"' : ""}, not ${JSON.stringify(id)}`);
    }
  };
  for (const name of names) {
    const quantity = quantities[name]!;
    const field = `${where} quantity ${name}`;
    if (!NAME.test(name) || name === "t") throw new RangeError(`${field}: names use letters, digits and _, start with a letter, and cannot be "t"`);
    if (typeof quantity !== "object" || quantity === null) throw new RangeError(`${field} must be an object`);
    if (!(METRIC_QUANTITY_KINDS as readonly string[]).includes(quantity.of)) throw new RangeError(`${field}: "of" must be one of ${METRIC_QUANTITY_KINDS.join(", ")}`);
    if ((METRIC_PAIR_QUANTITIES as readonly string[]).includes(quantity.of)) {
      const route = quantity.of === "routeLatency" || quantity.of === "routeHops";
      known(quantity.from, `${field} from`, quantity.of !== "elevation" && quantity.of !== "azimuth" && !route);
      known(quantity.to, `${field} to`, !route);
      if ((quantity.of === "elevation" || quantity.of === "azimuth") && !sites.has(quantity.from!)) throw new RangeError(`${field}: ${quantity.of} is seen from a ground site or mover`);
      if (quantity.from === quantity.to) throw new RangeError(`${field}: from and to must differ`);
      if (quantity.asset !== undefined) throw new RangeError(`${field}: ${quantity.of} takes from and to, not asset`);
    } else {
      known(quantity.asset, `${field} asset`, false);
      if (quantity.from !== undefined || quantity.to !== undefined) throw new RangeError(`${field}: ${quantity.of} takes asset, not from and to`);
    }
  }
  if (typeof metric.expression !== "string" || !metric.expression.trim()) throw new RangeError(`${where} needs an expression`);
  if (metric.condition !== undefined && (typeof metric.condition !== "string" || !metric.condition.trim())) throw new RangeError(`${where} condition must be a formula`);
  if (metric.unit !== undefined && (typeof metric.unit !== "string" || metric.unit.length > 32)) throw new RangeError(`${where} unit must be a short label`);
  compileMetric(metric, where);
}
