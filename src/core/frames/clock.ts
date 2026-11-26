import { finite, positive } from "../validation.ts";

const SECONDS_PER_DAY = 86400;

export function startOfDayUnixS(timeUnixS: number): number {
  finite(timeUnixS, "timeUnixS");
  return Math.floor(timeUnixS / SECONDS_PER_DAY) * SECONDS_PER_DAY;
}

export function startOfCurrentDayUnixS(): number {
  return startOfDayUnixS(Date.now() / 1000);
}

export class SimulationClock {
  #epochUnixS: number;
  #timeUnixS: number;
  #rate = 1;
  #running = false;

  constructor(epochUnixS: number) {
    finite(epochUnixS, "epochUnixS");
    this.#epochUnixS = this.#timeUnixS = epochUnixS;
  }

  get timeUnixS(): number { return this.#timeUnixS; }
  get running(): boolean { return this.#running; }
  get rate(): number { return this.#rate; }

  set rate(value: number) {
    positive(value, "rate");
    this.#rate = value;
  }

  play(): void { this.#running = true; }
  pause(): void { this.#running = false; }

  reset(epochUnixS = this.#epochUnixS): void {
    finite(epochUnixS, "epochUnixS");
    this.#epochUnixS = this.#timeUnixS = epochUnixS;
    this.pause();
  }

  step(deltaS: number): void {
    this.#shift(deltaS);
    this.pause();
  }

  advance(wallDeltaS: number): void {
    finite(wallDeltaS, "wallDeltaS");
    if (wallDeltaS < 0) throw new RangeError("wallDeltaS cannot be negative");
    if (this.#running) this.#shift(wallDeltaS * this.#rate);
  }

  #shift(deltaS: number): void {
    finite(deltaS, "deltaS");
    const next = this.#timeUnixS + deltaS;
    finite(next, "simulation time");
    this.#timeUnixS = next;
  }
}
