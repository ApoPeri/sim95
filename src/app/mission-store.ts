import { cloneMission, validateMission } from "../core/scenario/mission.ts";
import type { Mission } from "../core/types.ts";

/** Frozen all the way down. */
const frozen = new WeakSet<object>();
function freeze(value: unknown): void {
  if (value && typeof value === "object" && !frozen.has(value)) {
    for (const child of Object.values(value)) freeze(child);
    frozen.add(Object.freeze(value));
  }
}

/** Whether two parts of a mission say the same: a field set to undefined is as good as absent. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b || (a !== a && b !== b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((item, k) => sameValue(item, (b as unknown[])[k]));
  const first = a as Record<string, unknown>, second = b as Record<string, unknown>;
  for (const key in first) if (!sameValue(first[key], second[key])) return false;
  for (const key in second) if (second[key] !== undefined && first[key] === undefined) return false;
  return true;
}

/** `next` with the assets that are as they were `before`: what was worked out for one outlives edits to the others. */
function keepUnchanged<T extends { readonly id: string }>(next: readonly T[], before: readonly T[]): readonly T[] {
  const known = new Map(before.map(asset => [asset.id, asset]));
  const kept = next.map(asset => { const old = known.get(asset.id); return old && sameValue(old, asset) ? old : asset; });
  return kept.length === before.length && kept.every((asset, k) => asset === before[k]) ? before : kept;
}

function snapshot(mission: Mission, before?: Mission): Mission {
  validateMission(mission);
  let copy = cloneMission(mission);
  if (before) copy = { ...copy, groups: keepUnchanged(copy.groups, before.groups), satellites: keepUnchanged(copy.satellites, before.satellites), stations: keepUnchanged(copy.stations, before.stations), ...(copy.movers ? { movers: keepUnchanged(copy.movers, before.movers ?? []) } : {}) };
  freeze(copy);
  return copy;
}

export class MissionStore {
  #mission: Mission;
  #past: Mission[] = [];
  #future: Mission[] = [];
  #revision = 0;
  // Key of the commit that made the current mission, when it may be folded into.
  #coalesceKey: string | null = null;

  constructor(mission: Mission) { this.#mission = snapshot(mission); }
  get mission(): Mission { return this.#mission; }
  get revision(): number { return this.#revision; }
  get canUndo(): boolean { return this.#past.length > 0; }
  get canRedo(): boolean { return this.#future.length > 0; }

  /**
   * Makes `mission` current. Successive commits with the same `coalesce` key (one drag or
   * key-hold gesture) replace each other, so the whole gesture is a single undo step.
   */
  commit(mission: Mission, options?: { readonly coalesce?: string }): void {
    const next = snapshot(mission, this.#mission);
    if (sameValue(next, this.#mission)) return;
    const key = options?.coalesce ?? null;
    if (key === null || key !== this.#coalesceKey || this.#past.length === 0) {
      this.#past.push(this.#mission);
      if (this.#past.length > 50) this.#past.shift();
    }
    this.#coalesceKey = key;
    this.#future = [];
    this.#mission = next;
    this.#revision += 1;
  }

  undo(): boolean {
    const previous = this.#past.pop();
    if (!previous) return false;
    this.#coalesceKey = null;
    this.#future.push(this.#mission);
    this.#mission = previous;
    this.#revision += 1;
    return true;
  }

  redo(): boolean {
    const next = this.#future.pop();
    if (!next) return false;
    this.#coalesceKey = null;
    this.#past.push(this.#mission);
    this.#mission = next;
    this.#revision += 1;
    return true;
  }
}
