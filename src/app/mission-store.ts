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

  constructor(mission: Mission) { this.#mission = snapshot(mission); }
  get mission(): Mission { return this.#mission; }
  get revision(): number { return this.#revision; }
  get canUndo(): boolean { return this.#past.length > 0; }
  get canRedo(): boolean { return this.#future.length > 0; }

  commit(mission: Mission): void {
    const next = snapshot(mission);
    if (JSON.stringify(next) === JSON.stringify(this.#mission)) return;
    this.#past.push(this.#mission);
    if (this.#past.length > 50) this.#past.shift();
    this.#future = [];
    this.#mission = next;
    this.#revision += 1;
  }

  undo(): boolean {
    const previous = this.#past.pop();
    if (!previous) return false;
    this.#future.push(this.#mission);
    this.#mission = previous;
    this.#revision += 1;
    return true;
  }

  redo(): boolean {
    const next = this.#future.pop();
    if (!next) return false;
    this.#past.push(this.#mission);
    this.#mission = next;
    this.#revision += 1;
    return true;
  }
}
