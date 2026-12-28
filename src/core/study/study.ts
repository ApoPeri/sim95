// A scenario file can carry the study around its assets: what it is for, the cases it
// compares, the analyses that produce its results, notable events and how to present it.
// Everything here is optional; a file without it is a plain scenario.
import { regenerateChanged } from "../scenario/generators.ts";
import { extensionFields, validateExtensionFields, type ExtensionFields } from "../scenario/extension-fields.ts";
import { validateMetric, type MetricFields } from "./metric.ts";
import type { Mission, Vector3 } from "../types.ts";
import { finite, inRange, positive } from "../validation.ts";

export interface StudyReference {
  readonly title: string;
  readonly url?: string;
}

/** Free-text description of the study. Shown in the Study panel and written into reports. */
export interface StudyInfo {
  readonly summary?: string;
  readonly objective?: string;
  readonly questions?: readonly string[];
  readonly assumptions?: readonly string[];
  readonly limitations?: readonly string[];
  readonly references?: readonly StudyReference[];
  readonly author?: string;
  readonly revision?: string;
  readonly tags?: readonly string[];
  /** Study span from the mission epoch: the default window for every analysis (default 1 day). */
  readonly durationS?: number;
}

/** A notable moment on the study timeline. */
export interface StudyEvent {
  readonly timeOffsetS: number;
  readonly label: string;
  readonly assetId?: string;
  readonly notes?: string;
}

export const STUDY_DISPLAY_KEYS = [
  "trails", "names", "sensors", "satellites", "model", "rings", "clouds", "grid", "haze", "glow",
  "eciAxes", "ecefAxes", "moon", "lagrangePoints", "earthMoonRotating",
  "isl", "downlinks", "moverLinks", "route", "linkLengths",
] as const;
export type StudyDisplayKey = typeof STUDY_DISPLAY_KEYS[number];

/** Globe styles: the lit photographic Earth, a green phosphor vector map, or a flat gray map on white. */
export const MAP_THEMES = ["natural", "phosphor", "paper"] as const;
export type MapTheme = typeof MAP_THEMES[number];

export const STUDY_TABS: readonly string[] = ["properties", "links", "analysis", "coord", "report"];

/** How the scene looks when the file opens. */
export interface StudyView {
  /** Clock offset from the epoch to open at. */
  readonly startOffsetS?: number;
  /** Simulation seconds per wall-clock second. */
  readonly timeRate?: number;
  readonly playing?: boolean;
  /** Asset to select (and, with `follow`, keep the camera on). */
  readonly selectedId?: string;
  /** Asset id, "earth" or "moon" for the camera to follow. */
  readonly follow?: string;
  /** A camera pose captured with View > Save View to Scenario (scene units, Earth radii). */
  readonly camera?: { readonly position: Vector3; readonly target: Vector3; readonly up: Vector3 };
  readonly display?: Partial<Record<StudyDisplayKey, boolean>>;
  /** Globe style: natural (default), phosphor or paper. */
  readonly theme?: MapTheme;
  /** Side-panel tab to show: properties, links, analysis, coord or report. */
  readonly tab?: string;
}

/**
 * A variant of the base scenario. `set` maps paths to new values, e.g.
 * `"controlLoop.pathId": "onboard"` or `"satellites[hub].orbit.semiMajorAxisM": 5e6`
 * (a `[id]` segment picks an array entry by id, `[2]` by index). A `sweep` expands the case
 * into one case per value.
 */
export interface StudyCase {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly set?: Readonly<Record<string, unknown>>;
  /**
   * One case per value. Give a `path` and its `values`, or name a `parameter`: its values are
   * then in the parameter's units, and default to all of the parameter's choices.
   */
  readonly sweep?: { readonly path?: string; readonly parameter?: string; readonly values?: readonly unknown[] };
}

/**
 * A named setting a reader can change, for example from a slider in an embedded page. It sets
 * the value at `path` (as a case does). Give either `values` (a list of choices) or `min` and
 * `max` (a range, with an optional `step`). Values are in the parameter's own units; the
 * scenario stores `value × scale`, so a parameter can be shown in degrees and stored in radians.
 */
export interface StudyParameter {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  /** Shown after the value, e.g. "deg" or "km". */
  readonly unit?: string;
  readonly description?: string;
  readonly values?: readonly unknown[];
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  /** What the scenario stores per unit shown. Default 1. */
  readonly scale?: number;
}

interface AnalysisBase {
  readonly id: string;
  readonly name?: string;
  readonly notes?: string;
  /** Cases to run on (all cases, or the base scenario when the study has none, by default). */
  readonly cases?: readonly string[];
  readonly startOffsetS?: number;
  readonly durationS?: number;
  readonly stepS?: number;
}

export type StudyAnalysis =
  | AnalysisBase & {
    readonly kind: "contacts";
    /** Satellite or constellation ids; a constellation stands for all its members. */
    readonly satelliteIds?: readonly string[];
    readonly stationIds?: readonly string[];
  }
  | AnalysisBase & {
    readonly kind: "coverage";
    readonly latitudeMinRad?: number; readonly latitudeMaxRad?: number;
    readonly longitudeMinRad?: number; readonly longitudeMaxRad?: number;
    readonly gridStepRad?: number; readonly minimumElevationRad?: number; readonly useSensors?: boolean;
    /** Sensor coverage: count a look at any time during each step, not only at sample times. */
    readonly sweep?: boolean;
    /** Sensor coverage: a grid point counts as seen when any part of its cell is. */
    readonly wholeCell?: boolean;
  }
  | AnalysisBase & {
    readonly kind: "sensorContacts";
    /** Satellite or constellation ids; a constellation stands for all its members. */
    readonly observerIds: readonly string[];
    readonly targetIds: readonly string[];
  }
  | AnalysisBase & { readonly kind: "network"; readonly fromId: string; readonly toId: string }
  | AnalysisBase & { readonly kind: "lighting"; readonly stationIds?: readonly string[] }
  | AnalysisBase & { readonly kind: "controlLoop" }
  | AnalysisBase & MetricFields & { readonly kind: "metric" };

export const STUDY_ANALYSIS_KINDS = ["contacts", "coverage", "sensorContacts", "network", "lighting", "controlLoop", "metric"] as const;

/** Role and notes any asset or constellation may carry. */
export interface AssetDescription extends ExtensionFields {
  /** A few words on what the asset does in this scenario. */
  readonly role?: string;
  readonly notes?: string;
}

const MAX_TEXT = 20000;

/** Deep copy of plain JSON data (everything a scenario file holds). */
function jsonClone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}
const MAX_ITEMS = 256;

function text(value: unknown, name: string, maximum = MAX_TEXT): void {
  if (typeof value !== "string" || value.length > maximum) throw new RangeError(`${name} must be a string of at most ${maximum} characters`);
}
function optionalText(value: unknown, name: string, maximum = MAX_TEXT): void {
  if (value !== undefined) text(value, name, maximum);
}
function textList(value: unknown, name: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > MAX_ITEMS) throw new RangeError(`${name} must be an array of at most ${MAX_ITEMS} strings`);
  for (const item of value) text(item, `${name} entry`);
}
function plainObject(value: unknown, name: string): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RangeError(`${name} must be an object`);
}
function idList(value: unknown, name: string, known: ReadonlySet<string>): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > MAX_ITEMS) throw new RangeError(`${name} must be an array of ids`);
  for (const id of value) if (typeof id !== "string" || !known.has(id)) throw new RangeError(`${name} names an unknown id: ${String(id)}`);
}

export function validateAssetDescription(asset: AssetDescription, name: string): void {
  optionalText(asset.role, `${name} role`, 200);
  optionalText(asset.notes, `${name} notes`);
  validateExtensionFields(asset, name);
}

export function validateStudyInfo(study: StudyInfo): void {
  plainObject(study, "study");
  for (const key of ["summary", "objective", "author", "revision"] as const) optionalText(study[key], `study.${key}`);
  for (const key of ["questions", "assumptions", "limitations", "tags"] as const) textList(study[key], `study.${key}`);
  if (study.references !== undefined) {
    if (!Array.isArray(study.references) || study.references.length > MAX_ITEMS) throw new RangeError("study.references must be an array");
    for (const reference of study.references) {
      plainObject(reference, "study.references entry");
      text(reference.title, "study.references title", 1000);
      if (reference.url !== undefined && (typeof reference.url !== "string" || !/^https?:\/\//.test(reference.url))) throw new RangeError("study.references url must be an http(s) URL");
    }
  }
  if (study.durationS !== undefined) inRange(study.durationS, 1, 366 * 86400, "study.durationS");
}

export function validateStudyEvents(events: readonly StudyEvent[], assetIds: ReadonlySet<string>): void {
  if (!Array.isArray(events) || events.length > 1000) throw new RangeError("events must be an array of at most 1000 events");
  for (const event of events) {
    plainObject(event, "event");
    finite(event.timeOffsetS, "event timeOffsetS");
    text(event.label, "event label", 200);
    if (event.assetId !== undefined && !assetIds.has(event.assetId)) throw new RangeError(`event assetId names an unknown asset: ${event.assetId}`);
    optionalText(event.notes, "event notes");
  }
}

export function validateStudyView(view: StudyView, assetIds: ReadonlySet<string>): void {
  plainObject(view, "view");
  if (view.startOffsetS !== undefined) finite(view.startOffsetS, "view.startOffsetS");
  if (view.timeRate !== undefined) inRange(view.timeRate, -1e6, 1e6, "view.timeRate");
  if (view.playing !== undefined && typeof view.playing !== "boolean") throw new RangeError("view.playing must be a boolean");
  if (view.selectedId !== undefined && !assetIds.has(view.selectedId)) throw new RangeError(`view.selectedId names an unknown asset: ${view.selectedId}`);
  if (view.follow !== undefined && view.follow !== "earth" && view.follow !== "moon" && !assetIds.has(view.follow)) throw new RangeError(`view.follow names an unknown asset: ${view.follow}`);
  if (view.camera !== undefined) {
    plainObject(view.camera, "view.camera");
    for (const key of ["position", "target", "up"] as const) {
      const vector = view.camera[key];
      if (!Array.isArray(vector) || vector.length !== 3 || !vector.every(Number.isFinite)) throw new RangeError(`view.camera.${key} must be three finite numbers`);
    }
  }
  if (view.display !== undefined) {
    plainObject(view.display, "view.display");
    for (const [key, value] of Object.entries(view.display)) {
      if (!(STUDY_DISPLAY_KEYS as readonly string[]).includes(key)) throw new RangeError(`view.display has an unknown setting: ${key} (expected one of ${STUDY_DISPLAY_KEYS.join(", ")})`);
      if (typeof value !== "boolean") throw new RangeError(`view.display.${key} must be a boolean`);
    }
  }
  if (view.theme !== undefined && !(MAP_THEMES as readonly string[]).includes(view.theme)) throw new RangeError(`view.theme must be one of ${MAP_THEMES.join(", ")}`);
  if (view.tab !== undefined && !STUDY_TABS.includes(view.tab)) throw new RangeError(`view.tab must be one of ${STUDY_TABS.join(", ")}`);
}

export function validateStudyAnalyses(analyses: readonly StudyAnalysis[], mission: Mission, caseIds: ReadonlySet<string>): void {
  if (!Array.isArray(analyses) || analyses.length > 64) throw new RangeError("analyses must be an array of at most 64 analyses");
  const satellites = new Set(mission.satellites.map(item => item.id));
  // Where a list names satellites, a constellation id stands for its members, so the list
  // still fits when a case changes how many members a generated constellation has.
  const satellitesOrGroups = new Set([...satellites, ...mission.groups.map(item => item.id)]);
  const stations = new Set(mission.stations.map(item => item.id));
  const movers = new Set((mission.movers ?? []).map(item => item.id));
  const nodes = new Set([...satellites, ...stations, ...movers]);
  const ids = new Set<string>();
  for (const analysis of analyses) {
    plainObject(analysis, "analysis");
    if (typeof analysis.id !== "string" || !analysis.id || analysis.id.length > 128 || ids.has(analysis.id)) throw new RangeError("Each analysis needs a unique id");
    ids.add(analysis.id);
    if (!(STUDY_ANALYSIS_KINDS as readonly string[]).includes(analysis.kind)) throw new RangeError(`analysis ${analysis.id}: kind must be one of ${STUDY_ANALYSIS_KINDS.join(", ")}`);
    optionalText(analysis.name, `analysis ${analysis.id} name`, 200);
    optionalText(analysis.notes, `analysis ${analysis.id} notes`);
    idList(analysis.cases, `analysis ${analysis.id} cases`, caseIds);
    if (analysis.startOffsetS !== undefined) finite(analysis.startOffsetS, `analysis ${analysis.id} startOffsetS`);
    if (analysis.durationS !== undefined) inRange(analysis.durationS, 1, 7 * 86400, `analysis ${analysis.id} durationS`);
    if (analysis.stepS !== undefined) positive(analysis.stepS, `analysis ${analysis.id} stepS`);
    const where = `analysis ${analysis.id}`;
    switch (analysis.kind) {
      case "contacts":
        idList(analysis.satelliteIds, `${where} satelliteIds`, satellitesOrGroups);
        idList(analysis.stationIds, `${where} stationIds`, stations);
        break;
      case "coverage":
        for (const key of ["latitudeMinRad", "latitudeMaxRad"] as const) if (analysis[key] !== undefined) inRange(analysis[key]!, -Math.PI / 2, Math.PI / 2, `${where} ${key}`);
        for (const key of ["longitudeMinRad", "longitudeMaxRad"] as const) if (analysis[key] !== undefined) inRange(analysis[key]!, -Math.PI, Math.PI, `${where} ${key}`);
        if (analysis.gridStepRad !== undefined) inRange(analysis.gridStepRad, 1e-3, 0.5, `${where} gridStepRad`);
        if (analysis.minimumElevationRad !== undefined) inRange(analysis.minimumElevationRad, 0, Math.PI / 2, `${where} minimumElevationRad`);
        for (const key of ["useSensors", "sweep", "wholeCell"] as const) if (analysis[key] !== undefined && typeof analysis[key] !== "boolean") throw new RangeError(`${where} ${key} must be a boolean`);
        break;
      case "sensorContacts":
        if (!Array.isArray(analysis.observerIds) || analysis.observerIds.length === 0) throw new RangeError(`${where} needs observerIds`);
        idList(analysis.observerIds, `${where} observerIds`, satellitesOrGroups);
        if (!Array.isArray(analysis.targetIds) || analysis.targetIds.length === 0) throw new RangeError(`${where} needs targetIds`);
        idList(analysis.targetIds, `${where} targetIds`, nodes);
        break;
      case "network":
        idList([analysis.fromId, analysis.toId], `${where} fromId/toId`, nodes);
        break;
      case "lighting":
        idList(analysis.stationIds, `${where} stationIds`, stations);
        break;
      case "controlLoop":
        if (!mission.controlLoop) throw new RangeError(`${where}: the scenario has no controlLoop block`);
        break;
      case "metric":
        validateMetric(analysis, nodes, new Set([...stations, ...movers]), where);
        break;
    }
  }
}

// ---- Parameters ----------------------------------------------------------------------------

export const MAX_STUDY_PARAMETERS = 32;
const MAX_CHOICES = 32;

export function validateStudyParameters(parameters: readonly StudyParameter[]): void {
  if (!Array.isArray(parameters) || parameters.length > MAX_STUDY_PARAMETERS) throw new RangeError(`parameters must be an array of at most ${MAX_STUDY_PARAMETERS} parameters`);
  const ids = new Set<string>();
  for (const parameter of parameters) {
    plainObject(parameter, "parameter");
    if (typeof parameter.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(parameter.id)) throw new RangeError("Each parameter needs an id of letters, digits, _ or -");
    if (ids.has(parameter.id)) throw new RangeError(`Duplicate parameter id: ${parameter.id}`);
    ids.add(parameter.id);
    const where = `parameter ${parameter.id}`;
    text(parameter.label, `${where} label`, 200);
    if (typeof parameter.path !== "string") throw new RangeError(`${where} needs a path`);
    parseStudyPath(parameter.path);
    optionalText(parameter.unit, `${where} unit`, 40);
    optionalText(parameter.description, `${where} description`);
    if (parameter.scale !== undefined) { finite(parameter.scale, `${where} scale`); if (parameter.scale === 0) throw new RangeError(`${where} scale must not be zero`); }
    const range = parameter.min !== undefined || parameter.max !== undefined || parameter.step !== undefined;
    if ((parameter.values === undefined) === !range) throw new RangeError(`${where} needs either values or min and max`);
    if (parameter.values !== undefined) {
      if (!Array.isArray(parameter.values) || parameter.values.length === 0 || parameter.values.length > MAX_CHOICES) throw new RangeError(`${where} values must list 1–${MAX_CHOICES} choices`);
      if (parameter.scale !== undefined && parameter.values.some((value: unknown) => typeof value !== "number")) throw new RangeError(`${where}: a scale needs numeric values`);
    } else {
      if (typeof parameter.min !== "number" || typeof parameter.max !== "number") throw new RangeError(`${where} needs both min and max`);
      finite(parameter.min, `${where} min`);
      finite(parameter.max, `${where} max`);
      if (parameter.max <= parameter.min) throw new RangeError(`${where} max must be greater than min`);
      if (parameter.step !== undefined) positive(parameter.step, `${where} step`);
    }
  }
}

/** Every value a parameter allows, when it has a short list of them (values, or a stepped range). */
export function parameterChoices(parameter: StudyParameter): readonly unknown[] | null {
  if (parameter.values) return parameter.values;
  if (parameter.step === undefined) return null;
  const count = Math.floor((parameter.max! - parameter.min!) / parameter.step + 1e-9) + 1;
  if (count > MAX_CHOICES) return null;
  return Array.from({ length: count }, (_, index) => Number((parameter.min! + index * parameter.step!).toPrecision(12)));
}

/** The values that must each give a valid scenario: every choice, or a range's two ends. */
export function parameterTestValues(parameter: StudyParameter): readonly unknown[] {
  return parameterChoices(parameter) ?? [parameter.min!, parameter.max!];
}

/** Checks a value a reader chose and returns the case assignment it makes. */
export function parameterAssignment(parameter: StudyParameter, value: unknown): readonly [string, unknown] {
  const where = `parameter ${parameter.id}`;
  if (parameter.values) {
    if (!parameter.values.some(choice => JSON.stringify(choice) === JSON.stringify(value))) throw new RangeError(`${where} must be one of ${parameter.values.map(valueLabel).join(", ")}`);
  } else {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new RangeError(`${where} must be a number`);
    if (value < parameter.min! - 1e-9 || value > parameter.max! + 1e-9) throw new RangeError(`${where} must be between ${parameter.min} and ${parameter.max}`);
    if (parameter.step !== undefined) {
      const steps = (value - parameter.min!) / parameter.step;
      if (Math.abs(steps - Math.round(steps)) > 1e-6) throw new RangeError(`${where} must be ${parameter.min} plus a multiple of ${parameter.step}`);
    }
  }
  return [parameter.path, typeof value === "number" && parameter.scale !== undefined ? value * parameter.scale : value];
}

/** The parameter's value in a scenario, in the parameter's units. */
export function parameterValue(mission: Mission, parameter: StudyParameter): unknown {
  const stored = getStudyPath(mission, parameter.path);
  return typeof stored === "number" && parameter.scale !== undefined ? Number((stored / parameter.scale).toPrecision(12)) : stored;
}

/**
 * A case that applies `values` (parameter id → value, in the parameters' units) after the
 * assignments of `item`, or on the base when `item` is null. Parameters win over the case.
 */
export function withParameters(mission: Mission, item: ResolvedCase | null, values: Readonly<Record<string, unknown>>): ResolvedCase | null {
  const entries = Object.entries(values);
  if (entries.length === 0) return item;
  const parameters = mission.parameters ?? [];
  const assignments = entries.map(([id, value]) => {
    const parameter = parameters.find(entry => entry.id === id);
    if (!parameter) throw new RangeError(`Unknown parameter: ${id}`);
    return parameterAssignment(parameter, value);
  });
  return { id: item?.id ?? "parameters", name: item?.name ?? "Parameters", assignments: [...(item?.assignments ?? []), ...assignments] };
}

/** Satellite ids from a list that may also name constellations, without repeats. */
export function satelliteIdsOf(mission: Mission, ids: readonly string[]): string[] {
  const groups = new Set(mission.groups.map(item => item.id));
  const out = new Set<string>();
  for (const id of ids) {
    if (groups.has(id)) { for (const satellite of mission.satellites) if (satellite.groupId === id) out.add(satellite.id); }
    else out.add(id);
  }
  return [...out];
}

// ---- Cases ---------------------------------------------------------------------------------

type Segment = { readonly key: string } | { readonly id: string } | { readonly index: number };

export function parseStudyPath(path: string): readonly Segment[] {
  if (typeof path !== "string" || !path || path.length > 500) throw new RangeError("A case path must be a non-empty string");
  const segments: Segment[] = [];
  const pattern = /([A-Za-z_][A-Za-z0-9_]*)|\[([^\]]+)\]|(\.)/gy;
  let match: RegExpExecArray | null;
  let expectKey = true;
  while (pattern.lastIndex < path.length && (match = pattern.exec(path))) {
    if (match[1] !== undefined) {
      if (!expectKey) throw new RangeError(`Malformed case path: ${path}`);
      segments.push({ key: match[1] });
      expectKey = false;
    } else if (match[2] !== undefined) {
      if (expectKey && segments.length === 0) throw new RangeError(`Malformed case path: ${path}`);
      const inner = match[2].trim();
      segments.push(/^\d+$/.test(inner) ? { index: Number(inner) } : { id: inner });
      expectKey = false;
    } else {
      if (expectKey) throw new RangeError(`Malformed case path: ${path}`);
      expectKey = true;
    }
  }
  if (pattern.lastIndex !== path.length || expectKey) throw new RangeError(`Malformed case path: ${path}`);
  const root = (segments[0] as { key?: string }).key;
  if (root === "version" || root === "cases" || root === "analyses" || root === "parameters" || root === "sweep") throw new RangeError(`A case cannot change ${root}`);
  return segments;
}

/** Returns a copy of `value` with `path` set to `next`; every step but the last must exist. */
export function setStudyPath(value: unknown, path: string, next: unknown): unknown {
  const segments = parseStudyPath(path);
  const apply = (node: unknown, depth: number): unknown => {
    const segment = segments[depth]!;
    const last = depth === segments.length - 1;
    if ("key" in segment) {
      if (!node || typeof node !== "object" || Array.isArray(node)) throw new RangeError(`Case path ${path}: ${segment.key} is not inside an object`);
      const record = node as Record<string, unknown>;
      if (!last && !(segment.key in record)) throw new RangeError(`Case path ${path}: no ${segment.key} in the scenario`);
      return { ...record, [segment.key]: last ? jsonClone(next) : apply(record[segment.key], depth + 1) };
    }
    if (!Array.isArray(node)) throw new RangeError(`Case path ${path}: [${"id" in segment ? segment.id : segment.index}] is not inside an array`);
    const index = "index" in segment ? segment.index : node.findIndex(item => item && typeof item === "object" && (item as { id?: unknown }).id === segment.id);
    if (index < 0 || index >= node.length) throw new RangeError(`Case path ${path}: no entry ${"id" in segment ? segment.id : segment.index}`);
    const copy = node.slice();
    copy[index] = last ? jsonClone(next) : apply(node[index], depth + 1);
    return copy;
  };
  return apply(value, 0);
}

/** A case after sweeps are expanded: each has the full list of path assignments. */
export interface ResolvedCase {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly assignments: readonly (readonly [string, unknown])[];
}

function valueLabel(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function resolveStudyCases(cases: readonly StudyCase[] | undefined, parameters: readonly StudyParameter[] = []): readonly ResolvedCase[] {
  if (cases === undefined) return [];
  if (!Array.isArray(cases) || cases.length > 64) throw new RangeError("cases must be an array of at most 64 cases");
  const out: ResolvedCase[] = [];
  for (const item of cases) {
    plainObject(item, "case");
    if (typeof item.id !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(item.id)) throw new RangeError("Each case needs an id of letters, digits, _ . or -");
    text(item.name, `case ${item.id} name`, 200);
    optionalText(item.description, `case ${item.id} description`);
    if (item.set !== undefined) plainObject(item.set, `case ${item.id} set`);
    const assignments = Object.entries(item.set ?? {});
    if (item.sweep === undefined) {
      out.push({ id: item.id, name: item.name, ...(item.description ? { description: item.description } : {}), assignments });
      continue;
    }
    plainObject(item.sweep, `case ${item.id} sweep`);
    const sweep = item.sweep;
    if ((sweep.path === undefined) === (sweep.parameter === undefined)) throw new RangeError(`case ${item.id} sweep needs a path or a parameter`);
    let steps: { label: string; assignment: readonly [string, unknown] }[];
    if (sweep.parameter !== undefined) {
      const parameter = parameters.find(entry => entry.id === sweep.parameter);
      if (!parameter) throw new RangeError(`case ${item.id} sweep names an unknown parameter: ${String(sweep.parameter)}`);
      const values = sweep.values ?? parameterChoices(parameter);
      if (!values) throw new RangeError(`case ${item.id} sweep needs values: parameter ${parameter.id} has no short list of choices`);
      if (!Array.isArray(values) || values.length === 0 || values.length > 32) throw new RangeError(`case ${item.id} sweep needs 1–32 values`);
      steps = values.map((value: unknown) => ({ label: `${parameter.label} = ${valueLabel(value)}${parameter.unit ? ` ${parameter.unit}` : ""}`, assignment: parameterAssignment(parameter, value) }));
    } else {
      if (typeof sweep.path !== "string") throw new RangeError(`case ${item.id} sweep path must be a string`);
      parseStudyPath(sweep.path);
      if (!Array.isArray(sweep.values) || sweep.values.length === 0 || sweep.values.length > 32) throw new RangeError(`case ${item.id} sweep needs 1–32 values`);
      steps = sweep.values.map((value: unknown) => ({ label: `${sweep.path!.split(".").pop()} = ${valueLabel(value)}`, assignment: [sweep.path!, value] as const }));
    }
    steps.forEach(({ label, assignment }, index) => out.push({
      id: `${item.id}.${index + 1}`, name: `${item.name}: ${label}`,
      ...(item.description ? { description: item.description } : {}),
      assignments: [...assignments, assignment],
    }));
  }
  const ids = new Set<string>();
  for (const item of out) {
    if (ids.has(item.id)) throw new RangeError(`Duplicate case id: ${item.id}`);
    ids.add(item.id);
  }
  return out;
}

/**
 * The scenario as one case defines it. The result keeps the study's description, cases and
 * analyses so it can be saved and reopened as the same study. Throws if the case does not
 * produce a valid scenario (the caller validates).
 */
export function applyStudyCase<T extends Mission>(mission: T, resolved: ResolvedCase): T {
  return withGenerators(mission, resolved.assignments, (value, path, next) => setStudyPath(value, path, next));
}

/**
 * Applies path assignments, remaking the members of any generated constellation whose `walker`
 * changed. Assignments to `satellites…` go last, so a case can both resize a constellation and
 * adjust one of its new members.
 */
function withGenerators<T extends Mission>(mission: T, assignments: Iterable<readonly [string, unknown]>, apply: (value: unknown, path: string, next: unknown) => unknown): T {
  const list = [...assignments];
  const onSatellites = ([path]: readonly [string, unknown]): boolean => path === "satellites" || path.startsWith("satellites[") || path.startsWith("satellites.");
  let value: unknown = mission;
  for (const [path, next] of list.filter(item => !onSatellites(item))) value = apply(value, path, next);
  value = regenerateChanged(mission, value as T);
  for (const [path, next] of list.filter(onSatellites)) value = apply(value, path, next);
  return value as T;
}

export function cloneStudyFields(mission: Mission): Partial<Mission> {
  return {
    ...(mission.study ? { study: jsonClone(mission.study) } : {}),
    ...(mission.events ? { events: jsonClone(mission.events) } : {}),
    ...(mission.view ? { view: jsonClone(mission.view) } : {}),
    ...(mission.parameters ? { parameters: jsonClone(mission.parameters) } : {}),
    ...(mission.cases ? { cases: jsonClone(mission.cases) } : {}),
    ...(mission.analyses ? { analyses: jsonClone(mission.analyses) } : {}),
    ...(mission.sweep ? { sweep: jsonClone(mission.sweep) } : {}),
    ...(mission.activeCase !== undefined ? { activeCase: mission.activeCase } : {}),
  };
}

/** The descriptive fields every asset carries through a copy: role, notes and x- fields. */
export function describedAsset<T extends AssetDescription>(asset: T): AssetDescription {
  return { ...(asset.role !== undefined ? { role: asset.role } : {}), ...(asset.notes !== undefined ? { notes: asset.notes } : {}), ...extensionFields(asset) };
}

/** Reads a value at a case path (undefined when absent). */
export function getStudyPath(value: unknown, path: string): unknown {
  let node = value;
  for (const segment of parseStudyPath(path)) {
    if (node === null || typeof node !== "object") return undefined;
    if ("key" in segment) node = (node as Record<string, unknown>)[segment.key];
    else if (!Array.isArray(node)) return undefined;
    else node = "index" in segment ? node[segment.index] : node.find(item => item && typeof item === "object" && (item as { id?: unknown }).id === segment.id);
  }
  return node;
}

/**
 * The scenario with no case applied. A file saved while a case was active stores that
 * case's values; this resets them to `baseline` (the values before the case was applied),
 * or, without one, returns the scenario as stored.
 */
export function studyBase<T extends Mission>(mission: T, baseline?: Readonly<Record<string, unknown>>): T {
  const value = baseline ? withGenerators(mission, Object.entries(baseline), (node, path, original) => original === undefined ? removeStudyPath(node, path) : setStudyPath(node, path, original)) : mission;
  const { activeCase: _active, ...rest } = value;
  return rest as T;
}

function removeStudyPath(value: unknown, path: string): unknown {
  const segments = parseStudyPath(path);
  const last = segments.at(-1)!;
  if (!("key" in last)) return value;
  const parentPath = path.slice(0, path.lastIndexOf("."));
  if (!parentPath || parentPath === path) {
    const { [last.key]: _removed, ...rest } = value as Record<string, unknown>;
    return rest;
  }
  const parent = getStudyPath(value, parentPath);
  if (!parent || typeof parent !== "object" || Array.isArray(parent)) return value;
  const { [last.key]: _removed, ...rest } = parent as Record<string, unknown>;
  return setStudyPath(value, parentPath, rest);
}

/** The values a case will overwrite, so the case can be undone. */
export function studyCaseBaseline(mission: Mission, resolved: ResolvedCase): Record<string, unknown> {
  return Object.fromEntries(resolved.assignments.map(([path]) => [path, jsonClone(getStudyPath(mission, path))]));
}
