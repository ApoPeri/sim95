// Parametric sweeps: every combination of a few variables' values, each run through the same
// analyses. What can be varied is read from the scenario itself, so a sweep needs nothing
// declared in the file. Pure: the app spreads the runs over workers (src/app/sweep/).
import { validateMission } from "../scenario/mission.ts";
import type { CoverageVisibilityKernel } from "../access/coverage-kernel.ts";
import type { Mission } from "../types.ts";
import { analysisTitle, runAnalysis } from "./study-runner.ts";
import { applyStudyCase, getStudyPath, parameterChoices, type StudyAnalysis } from "./study.ts";
import { sweepName } from "./sweep-setup.ts";

const DEG = Math.PI / 180;
export const MAX_SWEEP_RUNS = 2000;
/** Constellations listed satellite by satellite can be varied together up to this size. */
const MAX_LISTED_MEMBERS = 500;

/** Something in the scenario a sweep can vary, with a range to start from. Values are in `unit`. */
export interface SweepVariable {
  readonly id: string;
  /** What a scenario file calls it, different from the object's others: "altitude", "inc". */
  readonly key: string;
  readonly label: string;
  readonly unit: string;
  /** Where the value goes; more than one for a constellation whose satellites are listed. */
  readonly paths: readonly string[];
  /** What the scenario stores per unit shown. */
  readonly scale: number;
  readonly current: number | null;
  readonly from: number;
  readonly to: number;
  /** The only values it can take, when they are few. */
  readonly choices?: readonly number[];
  /** Values are whole multiples of this. */
  readonly multipleOf?: number;
}

/** An object and what can be varied on it. */
export interface SweepSubject {
  readonly id: string;
  readonly name: string;
  readonly variables: readonly SweepVariable[];
}

export interface SweepAxis {
  readonly id: string;
  /** What formulas call it. */
  readonly name?: string;
  readonly label: string;
  readonly unit: string;
  readonly paths: readonly string[];
  readonly scale: number;
  readonly values: readonly number[];
}

/** One run to make: a value per axis, and what the settings that follow a formula get. */
export interface SweepPoint {
  readonly inputs: readonly number[];
  readonly set?: readonly (readonly [string, number])[];
}

export interface SweepOutput {
  readonly id: string;
  readonly analysis: string;
  readonly label: string;
  readonly unit: string;
  readonly value: number | null;
}

export interface SweepRun {
  readonly index: number;
  readonly inputs: readonly number[];
  readonly outputs: readonly SweepOutput[];
  /** Why the combination is not a valid scenario, or an analysis failed. */
  readonly error?: string;
}

const tidy = (value: number): number => Number(value.toPrecision(10));
type Found = Omit<SweepVariable, "key"> & { readonly key?: string };

export function sweepSubjects(mission: Mission): readonly SweepSubject[] {
  const subjects: SweepSubject[] = [];
  const add = (id: string, name: string, variables: readonly (Found | null)[]): void => {
    const keys = new Set<string>();
    const found = variables.filter((item): item is Found => item !== null).map(item => {
      const key = item.key ?? sweepName(item.label, keys);
      keys.add(key);
      return { ...item, key };
    });
    if (found.length) subjects.push({ id, name, variables: found });
  };
  /** A variable whose paths all hold the same number, or null. */
  const variable = (label: string, unit: string, scale: number, paths: readonly string[], range: (value: number) => readonly [number, number], more: Partial<SweepVariable> = {}): Found | null => {
    const stored = paths.map(path => getStudyPath(mission, path));
    const first = stored[0];
    if (typeof first !== "number" || stored.some(value => typeof value !== "number" || Math.abs(value - first) > 1e-9 * Math.max(1, Math.abs(first)))) return null;
    const current = tidy(first / scale), [from, to] = range(current);
    return { id: paths[0]!, label, unit, paths, scale, current, from: tidy(from), to: tidy(to), ...more };
  };
  const about = (spread: number, low: number, high: number) => (value: number): readonly [number, number] => [Math.max(low, Math.round(value - spread)), Math.min(high, Math.round(value + spread))];
  const scaled = (low: number, high: number) => (value: number): readonly [number, number] => [Number((value * low).toPrecision(3)), Number((value * high).toPrecision(3))];
  const semiMajor = (paths: readonly string[]) => variable("SMA", "km", 1000, paths, scaled(0.98, 1.1));
  const inclination = (paths: readonly string[]) => variable("Inc", "deg", DEG, paths, about(20, 0, 180));
  const halfAngle = (name: string, paths: readonly string[]) => variable(`${name} half-angle`, "deg", DEG, paths, scaled(0.5, 1.5));
  const full = (): readonly [number, number] => [0, 300];
  const half = scaled(0.5, 1.5);
  const decibels = (value: number): readonly [number, number] => [value - 6, value + 6];
  /** What a constellation's links depend on, when it has a network. */
  const network = (group: Mission["groups"][number]): (Found | null)[] => {
    const at = `groups[${group.id}].network`;
    return group.network ? [
      variable("Max link range", "km", 1000, [`${at}.maximumRangeM`], half),
      variable("Links per satellite", "", 1, [`${at}.maxIslPerSatellite`], value => [1, Math.max(4, value)], { multipleOf: 1 }),
      variable("Downlink min elevation", "deg", DEG, [`${at}.downlinkMinimumElevationRad`], () => [0, 30]),
      ...(group.network.rf ? [
        variable("Transmit power", "W", 1, [`${at}.rf.transmitPowerW`], scaled(0.25, 4)),
        variable("Antenna gain", "dBi", 1, [`${at}.rf.antennaGainDbi`], decibels),
        variable("Data rate", "Mbps", 1e6, [`${at}.rf.dataRateBps`], scaled(0.25, 4)),
        variable("Frequency", "GHz", 1e9, [`${at}.rf.frequencyHz`], half),
      ] : []),
    ] : [];
  };

  add("parameters", "Study parameters", (mission.parameters ?? []).map(item => {
    const choices = parameterChoices(item);
    if (choices && !choices.every(value => typeof value === "number")) return null;
    const numbers = choices as readonly number[] | null, scale = item.scale ?? 1;
    const stored = getStudyPath(mission, item.path);
    return {
      id: item.id, key: item.id, label: item.label, unit: item.unit ?? "", paths: [item.path], scale, current: typeof stored === "number" ? tidy(stored / scale) : null,
      from: numbers ? Math.min(...numbers) : item.min!, to: numbers ? Math.max(...numbers) : item.max!, ...(numbers ? { choices: numbers } : {}),
    };
  }));
  for (const group of mission.groups) {
    const at = `groups[${group.id}].walker`;
    if (group.walker) {
      const { total, planes } = group.walker;
      add(group.id, group.name, [
        variable("Satellites", "", 1, [`${at}.total`], value => [Math.max(planes, planes * Math.round(value / planes / 2)), value * 2], { multipleOf: planes }),
        variable("Planes", "", 1, [`${at}.planes`], () => [1, total], { choices: Array.from({ length: total }, (_, k) => k + 1).filter(value => total % value === 0) }),
        variable("Altitude", "km", 1000, [`${at}.altitudeM`], scaled(0.7, 1.5)),
        inclination([`${at}.inclinationRad`]),
        planes > 1 ? variable("Phasing", "", 1, [`${at}.phasing`], () => [0, planes - 1], { multipleOf: 1 }) : null,
        ...(group.walker.member?.sensors ?? []).map((sensor, k) => halfAngle(sensor.name, [`${at}.member.sensors[${k}].geometry.halfAngleRad`])),
        variable("RAAN", "deg", DEG, [`${at}.raanRad`], full),
        variable("Stagger phase", "deg", DEG, [`${at}.stagger.phaseRad`], about(15, -180, 180)),
        variable("Stagger RAAN", "deg", DEG, [`${at}.stagger.raanRad`], about(15, -180, 180)),
        ...network(group),
      ]);
      continue;
    }
    const members = mission.satellites.filter(item => item.groupId === group.id && !item.tle && !item.ephemeris);
    if (members.length < 2 || members.length > MAX_LISTED_MEMBERS) { add(group.id, group.name, network(group)); continue; }
    const each = (path: string): string[] => members.map(item => `satellites[${item.id}].${path}`);
    // Only what the satellites have in common, so varying it keeps the constellation's shape.
    add(group.id, group.name, [semiMajor(each("orbit.semiMajorAxisM")), inclination(each("orbit.inclinationRad")),
      ...members[0]!.sensors.map((sensor, k) => halfAngle(sensor.name, each(`sensors[${k}].geometry.halfAngleRad`))), ...network(group)]);
  }
  const generated = new Set(mission.groups.filter(group => group.walker).map(group => group.id));
  for (const item of mission.satellites) {
    if (item.tle || item.ephemeris || (item.groupId !== null && generated.has(item.groupId))) continue;
    const at = `satellites[${item.id}]`;
    add(item.id, item.name, [
      semiMajor([`${at}.orbit.semiMajorAxisM`]),
      variable("Ecc", "", 1, [`${at}.orbit.eccentricity`], value => [0, Math.max(0.05, Math.min(0.9, value * 2))]),
      inclination([`${at}.orbit.inclinationRad`]),
      variable("RAAN", "deg", DEG, [`${at}.orbit.raanRad`], full),
      variable("AoP", "deg", DEG, [`${at}.orbit.argumentOfPeriapsisRad`], full),
      variable("MA", "deg", DEG, [`${at}.orbit.meanAnomalyRad`], full),
      ...item.sensors.map((sensor, k) => halfAngle(sensor.name, [`${at}.sensors[${k}].geometry.halfAngleRad`])),
      ...(item.propulsion ? [
        variable("Propellant", "kg", 1, [`${at}.propulsion.propellantMassKg`], half),
        variable("Dry mass", "kg", 1, [`${at}.propulsion.dryMassKg`], half),
        variable("Chemical Isp", "s", 1, [`${at}.propulsion.chemicalIspS`], scaled(0.8, 1.2)),
        variable("Electric thrust", "mN", 1e-3, [`${at}.propulsion.electricThrustN`], half),
        variable("Electric Isp", "s", 1, [`${at}.propulsion.electricIspS`], half),
      ] : []),
    ]);
  }
  for (const item of mission.stations) {
    const at = `stations[${item.id}].position`;
    add(item.id, item.name, [
      variable("Min elevation", "deg", DEG, [`${at}.minimumElevationRad`], () => [0, 30]),
      variable("Latitude", "deg", DEG, [`${at}.latitudeRad`], about(30, -90, 90)),
      variable("Longitude", "deg", DEG, [`${at}.longitudeRad`], about(30, -180, 180)),
      variable("Antenna gain", "dBi", 1, [`stations[${item.id}].rf.antennaGainDbi`], decibels),
      variable("Noise temperature", "K", 1, [`stations[${item.id}].rf.systemNoiseTemperatureK`], half),
    ]);
  }
  return subjects;
}

const PATH_UNITS: readonly (readonly [RegExp, string, number])[] = [
  [/Rad$/, "deg", DEG], [/Mps$/, "m/s", 1], [/Gbps$/, "Gbps", 1], [/Bps$/, "bps", 1], [/M2$/, "m²", 1], [/M$/, "m", 1], [/Kg$/, "kg", 1],
  [/Hz$/, "Hz", 1], [/Dbi$/, "dBi", 1], [/Db$/, "dB", 1], [/W$/, "W", 1], [/N$/, "N", 1], [/K$/, "K", 1], [/S$/, "s", 1],
];

/** Any number in the scenario as something to vary, by its path. Angles are shown in degrees. */
export function sweepPathVariable(mission: Mission, path: string): SweepVariable {
  const stored = getStudyPath(mission, path);
  if (typeof stored !== "number") throw new RangeError(`${path} is not a number in this scenario`);
  const field = /([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?$/.exec(path)?.[1] ?? path;
  const [suffix, unit, scale] = PATH_UNITS.find(([pattern]) => pattern.test(field)) ?? [null, "", 1];
  const words = (suffix ? field.replace(suffix, "") : field).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  const label = words.charAt(0).toUpperCase() + words.slice(1), current = tidy(stored / scale);
  const ends = current === 0 ? [0, 1] : [current * 0.5, current * 1.5].map(value => Number(value.toPrecision(3))).sort((a, b) => a - b);
  return { id: path, key: sweepName(label), label, unit, paths: [path], scale, current, from: ends[0]!, to: ends[1]! };
}

/** `count` steps between two ends, even or by equal ratios, moved to values the variable can take, without repeats. */
export function sweepValues(variable: Pick<SweepVariable, "choices" | "multipleOf">, from: number, to: number, count: number, spacing: "linear" | "log" = "linear"): readonly number[] {
  if (![from, to].every(Number.isFinite)) throw new RangeError("Enter a range");
  if (spacing === "log" && !(from > 0 && to > 0)) throw new RangeError("Log spacing needs a range above 0");
  if (!Number.isInteger(count) || count < 1 || count > 50) throw new RangeError("Steps must be 1 to 50");
  const { choices, multipleOf } = variable;
  const inside = choices?.filter(value => value >= Math.min(from, to) - 1e-9 && value <= Math.max(from, to) + 1e-9);
  if (inside && inside.length <= count) { if (!inside.length) throw new RangeError("No values in this range"); return inside; }
  const raw = Array.from({ length: count }, (_, k) => count === 1 ? from : spacing === "log" ? from * (to / from) ** (k / (count - 1)) : from + (to - from) * k / (count - 1));
  return [...new Set(raw.map(value => inside ? inside.reduce((best, choice) => Math.abs(choice - value) < Math.abs(best - value) ? choice : best)
    : multipleOf ? Math.max(multipleOf === 1 ? 0 : multipleOf, Math.round(value / multipleOf) * multipleOf) : tidy(value)))];
}

export function sweepSize(axes: readonly SweepAxis[]): number {
  return axes.length ? axes.reduce((product, axis) => product * axis.values.length, 1) : 0;
}

/** One combination's values; the last axis changes fastest. */
export function sweepInputs(axes: readonly SweepAxis[], index: number): readonly number[] {
  const inputs: number[] = [];
  for (const axis of [...axes].reverse()) {
    inputs.unshift(axis.values[index % axis.values.length]!);
    index = Math.floor(index / axis.values.length);
  }
  return inputs;
}

/** The scenario with one combination applied, and what formulas set. Throws when a value does not fit the scenario. */
export function sweepMission(mission: Mission, axes: readonly SweepAxis[], inputs: readonly number[], set: SweepPoint["set"] = []): Mission {
  const assignments = axes.flatMap((axis, k) => axis.paths.map(path => [path, inputs[k]! * axis.scale] as const));
  return applyStudyCase(mission, { id: "sweep", name: "Sweep", assignments: [...assignments, ...set] });
}

/** Runs one combination: number `index` of them all, or `point`. One that is not a valid scenario comes back with its error. */
export function runSweepPoint(mission: Mission, axes: readonly SweepAxis[], analyses: readonly StudyAnalysis[], index: number, coverageKernel?: CoverageVisibilityKernel, point?: SweepPoint): SweepRun {
  const inputs = point?.inputs ?? sweepInputs(axes, index);
  let variant: Mission;
  try {
    // The study around the assets can name satellites a smaller constellation no longer has.
    const { cases: _cases, parameters: _parameters, view: _view, events: _events, analyses: _analyses, activeCase: _active, sweep: _sweep, ...rest } = sweepMission(mission, axes, inputs, point?.set);
    variant = rest;
    validateMission(variant);
  } catch (error) { return { index, inputs, outputs: [], error: error instanceof Error ? error.message : String(error) }; }
  const outputs: SweepOutput[] = [];
  let failure: string | undefined;
  for (const analysis of analyses) {
    try {
      for (const { label, unit, value } of runAnalysis(variant, analysis, coverageKernel).figures) outputs.push({ id: `${analysis.id}/${label}`, analysis: analysisTitle(analysis), label, unit, value });
    } catch (error) { failure ??= `${analysisTitle(analysis)}: ${error instanceof Error ? error.message : String(error)}`; }
  }
  return { index, inputs, outputs, ...(failure ? { error: failure } : {}) };
}

/** Analyses any scenario can be swept with, besides the ones it declares. */
export function builtInSweepAnalyses(mission: Mission, durationS: number): readonly StudyAnalysis[] {
  const list: StudyAnalysis[] = [];
  if (!mission.satellites.length) return list;
  if (mission.stations.length) list.push({ id: "sweep-contacts", name: "Ground contacts", kind: "contacts", durationS });
  list.push({ id: "sweep-coverage", name: "Coverage", kind: "coverage", durationS, gridStepRad: 10 * DEG });
  const observers = mission.satellites.filter(item => item.sensors.length);
  if (!observers.length) return list;
  list.push({ id: "sweep-sensor-coverage", name: "Sensor coverage", kind: "coverage", useSensors: true, durationS, gridStepRad: 10 * DEG });
  // Constellations by name, so a sweep that resizes one still counts every member.
  const observerIds = [...new Set(observers.map(item => item.groupId ?? item.id))];
  if (mission.stations.length) list.push({ id: "sweep-sensor-contacts", name: "Sensor contacts", kind: "sensorContacts", observerIds, targetIds: mission.stations.map(item => item.id), durationS });
  return list;
}

export function sweepCsv(axes: readonly SweepAxis[], runs: readonly SweepRun[]): string {
  const quote = (value: string): string => /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  const named = (label: string, unit: string): string => unit ? `${label} (${unit})` : label;
  const outputs = new Map(runs.flatMap(run => run.outputs.map(item => [item.id, item] as const)));
  const lines = [["Run", ...axes.map(axis => named(axis.label, axis.unit)), ...[...outputs.values()].map(item => named(`${item.analysis}: ${item.label}`, item.unit)), "Error"]];
  for (const run of [...runs].sort((a, b) => a.index - b.index)) {
    const values = new Map(run.outputs.map(item => [item.id, item.value]));
    lines.push([String(run.index + 1), ...run.inputs.map(String), ...[...outputs.keys()].map(id => String(values.get(id) ?? "")), run.error ?? ""]);
  }
  return lines.map(line => line.map(quote).join(",")).join("\n");
}
