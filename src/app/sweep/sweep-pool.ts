// Spreads a sweep's runs over a few workers. Each asks for its next run when it finishes one, so
// slow combinations do not hold up the rest.
import type { SweepRun } from "../../core/study/sweep.ts";
import type { SweepJob, SweepRequest, SweepResponse } from "./sweep-worker.ts";

export interface SweepHandlers {
  run(run: SweepRun): void;
  done(): void;
  failed(message: string): void;
}

/** Starts a run for each of the job's points and returns a function that stops them. */
export function runSweep(job: SweepJob, handlers: SweepHandlers): () => void {
  const count = job.points.length;
  // One processor is left for the page, and memory limits how many copies of the scenario help.
  const size = Math.min(count, 6, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));
  let next = 0, finished = 0, stopped = false;
  const workers: Worker[] = [];
  const stop = (): void => { stopped = true; for (const worker of workers) worker.terminate(); };
  for (let k = 0; k < size; k += 1) {
    const worker = new Worker(new URL("./sweep-worker.ts", import.meta.url), { type: "module" });
    const send = (request: SweepRequest): void => worker.postMessage(request);
    workers.push(worker);
    worker.addEventListener("message", (event: MessageEvent<SweepResponse>) => {
      if (stopped) return;
      if (next < count) { send(next); next += 1; }
      handlers.run(event.data);
      finished += 1;
      if (finished === count) { stop(); handlers.done(); }
    });
    worker.addEventListener("error", event => {
      event.preventDefault();
      if (stopped) return;
      stop();
      handlers.failed(event.message || "the worker could not load");
    });
    send(job);
    send(next);
    next += 1;
  }
  return stop;
}
