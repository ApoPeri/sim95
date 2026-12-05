// Constellation generators: a group's `walker` block stands in for its member list.
//
// In memory a mission always holds every satellite, so propagation, analyses and the viewer
// see ordinary satellites. The file keeps only the generator: `serializeMission` leaves the
// members out when they are exactly what the generator makes (`compactGenerated`), and
// `parseMission` fills them back in (`expandGenerators`). When a case or an edit changes a
// group's `walker`, that group's members are made again (`regenerateChanged`).
//
// This module imports only pure helpers, so study.ts can use it without an import cycle.
import { TAU, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import type { ConstellationGroup, Mission, OrbitalElements, SatelliteAsset, ConstellationWalker, WalkerStagger } from "../types.ts";
import { finite, inRange, positive } from "../validation.ts";
import { moveSatelliteToBody } from "./central-body.ts";

/** Generated constellations are capped so a sweep typo cannot freeze the page. */
export const MAX_WALKER_TOTAL = 50000;

/** The numbers that place a Walker pattern's satellites. */
export interface WalkerGeometry {
  readonly pattern: "delta" | "star";
  readonly total: number;
  readonly planes: number;
  readonly phasing: number;
  readonly altitudeM: number;
  readonly inclinationRad: number;
  readonly raanRad: number;
  readonly epochUnixS: number;
  /** Alternate planes' slots moved ahead along the orbit; absent for a plain Walker pattern. */
  readonly stagger?: WalkerStagger;
}

export function validateWalkerGeometry(options: WalkerGeometry, where = "Walker"): void {
  if (options.pattern !== "delta" && options.pattern !== "star") throw new RangeError(`${where} pattern must be delta or star`);
  inRange(options.total, 1, MAX_WALKER_TOTAL, `${where} total`);
  inRange(options.planes, 1, options.total, `${where} planes`);
  inRange(options.phasing, 0, options.planes - 1, `${where} phasing`);
  if (![options.total, options.planes, options.phasing].every(Number.isInteger) || options.total % options.planes !== 0) {
    throw new RangeError(`${where} total, planes and phasing must be integers, and total must be a multiple of planes`);
  }
  positive(options.altitudeM, `${where} altitudeM`);
  inRange(options.inclinationRad, 0, Math.PI, `${where} inclinationRad`);
  finite(options.raanRad, `${where} raanRad`);
  finite(options.epochUnixS, `${where} epochUnixS`);
  if (options.stagger !== undefined) {
    const stagger = options.stagger;
    if (stagger === null || typeof stagger !== "object") throw new RangeError(`${where} stagger must be an object`);
    if (stagger.phaseRad !== undefined) inRange(stagger.phaseRad, -Math.PI, Math.PI, `${where} stagger phaseRad`);
    if (stagger.raanRad !== undefined) inRange(stagger.raanRad, -Math.PI, Math.PI, `${where} stagger raanRad`);
    if (stagger.slots !== undefined) {
      const perPlane = options.total / options.planes;
      if (!Array.isArray(stagger.slots) || stagger.slots.length === 0 || stagger.slots.some(slot => !Number.isInteger(slot) || slot < 1 || slot > perPlane)) {
        throw new RangeError(`${where} stagger slots must list slot numbers from 1 to ${perPlane}`);
      }
    }
  }
}

/** Circular orbits for a Walker T/P/F pattern, plane by plane. */
export function walkerElements(options: WalkerGeometry): readonly { readonly plane: number; readonly slot: number; readonly orbit: OrbitalElements }[] {
  validateWalkerGeometry(options);
  const perPlane = options.total / options.planes;
  const wrap = (angle: number): number => (angle % TAU + TAU) % TAU;
  const spread = options.pattern === "delta" ? TAU : Math.PI;
  const stagger = options.stagger;
  return Array.from({ length: options.total }, (_, index) => {
    const plane = Math.floor(index / perPlane);
    const slot = index % perPlane;
    const alternate = stagger !== undefined && plane % 2 === 1;
    const phaseShift = alternate && (stagger.slots === undefined || stagger.slots.includes(slot + 1)) ? stagger.phaseRad ?? 0 : 0;
    const raanShift = alternate ? stagger.raanRad ?? 0 : 0;
    return {
      plane, slot,
      orbit: {
        semiMajorAxisM: WGS84_SEMI_MAJOR_AXIS_M + options.altitudeM, eccentricity: 0, inclinationRad: options.inclinationRad,
        raanRad: wrap(options.raanRad + plane * spread / options.planes + raanShift),
        argumentOfPeriapsisRad: 0, meanAnomalyRad: wrap(TAU * (slot / perPlane + options.phasing * plane / options.total) + phaseShift), epochUnixS: options.epochUnixS,
      },
    };
  });
}

export function walkerMemberId(groupId: string, index: number): string {
  return `${groupId}-sat-${index + 1}`;
}

/** A `walker` block with its defaults filled in. */
export function walkerGeometry(spec: ConstellationWalker, missionEpochUnixS: number): WalkerGeometry {
  return {
    pattern: spec.pattern ?? "delta", total: spec.total, planes: spec.planes, phasing: spec.phasing ?? 0,
    altitudeM: spec.altitudeM, inclinationRad: spec.inclinationRad, raanRad: spec.raanRad ?? 0,
    epochUnixS: spec.epochUnixS ?? missionEpochUnixS,
    ...(spec.stagger !== undefined ? { stagger: spec.stagger } : {}),
  };
}

function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** The members a group's `walker` block makes. */
export function walkerMembers(group: ConstellationGroup, missionEpochUnixS: number): SatelliteAsset[] {
  const spec = group.walker;
  if (!spec) return [];
  const member = spec.member ?? {};
  const members = walkerElements(walkerGeometry(spec, missionEpochUnixS)).map(({ plane, slot, orbit }, index): SatelliteAsset => {
    const id = walkerMemberId(group.id, index);
    return {
      id, name: `${group.name} ${plane + 1}.${slot + 1}`, color: member.color ?? group.color, groupId: group.id, orbit,
      ...(member.propagator ? { propagator: member.propagator } : {}),
      ...(member.forceModel ? { forceModel: jsonClone(member.forceModel) } : {}),
      sensors: (member.sensors ?? []).map(sensor => ({ ...jsonClone(sensor), id: `${id}-${sensor.id}` })),
      ...(member.shape ? { shape: jsonClone(member.shape) } : {}),
      ...(member.bus ? { bus: jsonClone(member.bus) } : {}),
      ...(member.propulsion ? { propulsion: jsonClone(member.propulsion) } : {}),
    };
  });
  // Around the Moon `altitudeM` is above the Moon's surface, and members fly numerically.
  return group.centralBody === "moon" ? members.map(item => moveSatelliteToBody(item, "moon", item.orbit.epochUnixS)) : members;
}

/** Replaces the members of the named groups with freshly generated ones, in place in the list. */
function regenerate<T extends Mission>(mission: T, groupIds: ReadonlySet<string>): T {
  if (groupIds.size === 0) return mission;
  const fresh = new Map(mission.groups.filter(group => groupIds.has(group.id)).map(group => {
    try { return [group.id, walkerMembers(group, mission.epochUnixS)] as const; } catch (error) {
      throw new RangeError(`Constellation ${group.id} walker: ${error instanceof Error ? error.message : String(error)}`);
    }
  }));
  const satellites: SatelliteAsset[] = [];
  for (const satellite of mission.satellites) {
    if (satellite.groupId === null || !groupIds.has(satellite.groupId)) { satellites.push(satellite); continue; }
    // The first old member marks where the group's members go; the rest are dropped.
    const members = fresh.get(satellite.groupId);
    if (members) { satellites.push(...members); fresh.delete(satellite.groupId); }
  }
  for (const members of fresh.values()) satellites.push(...members);
  return { ...mission, satellites };
}

/** Fills in the members of every generated group that has none (a file as written). */
export function expandGenerators<T extends Mission>(mission: T): T {
  if (mission === null || typeof mission !== "object" || !Array.isArray(mission.groups) || !Array.isArray(mission.satellites)) return mission;
  const empty = new Set(mission.groups.filter(group => group !== null && typeof group === "object" && group.walker !== undefined).map(group => group.id));
  for (const satellite of mission.satellites) if (satellite?.groupId) empty.delete(satellite.groupId);
  return regenerate(mission, empty);
}

/** Remakes the members of every group whose `walker` differs between `before` and `after`. */
export function regenerateChanged<T extends Mission>(before: Mission, after: T): T {
  const previous = new Map(before.groups.map(group => [group.id, JSON.stringify(group.walker)]));
  const changed = new Set(after.groups.filter(group => group.walker !== undefined && previous.get(group.id) !== JSON.stringify(group.walker)).map(group => group.id));
  return regenerate(after, changed);
}

/** JSON with object keys sorted, so two equal values always compare equal. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, node: unknown) => node && typeof node === "object" && !Array.isArray(node)
    ? Object.fromEntries(Object.entries(node).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : node);
}

/**
 * The mission as a file stores it: the members of each generated group are left out when they
 * are exactly what the generator makes. Members that were edited are kept, so no edit is lost.
 */
export function compactGenerated<T extends Mission>(mission: T): T {
  const generated = new Set<string>();
  for (const group of mission.groups) {
    if (!group.walker) continue;
    const members = mission.satellites.filter(satellite => satellite.groupId === group.id);
    if (canonical(members) === canonical(walkerMembers(group, mission.epochUnixS))) generated.add(group.id);
  }
  if (generated.size === 0) return mission;
  return { ...mission, satellites: mission.satellites.filter(satellite => satellite.groupId === null || !generated.has(satellite.groupId)) };
}
