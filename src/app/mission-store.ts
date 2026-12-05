import { cloneMission, validateMission } from "../core/scenario/mission.ts";
import type { Mission } from "../core/types.ts";

function freeze(value: unknown): void {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
}

function snapshot(mission: Mission): Mission {
  validateMission(mission);
  const copy = cloneMission(mission);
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
    const next = snapshot(mission);
    if (JSON.stringify(next) === JSON.stringify(this.#mission)) return;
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
