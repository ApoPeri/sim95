// Runs sweep combinations one at a time, as the pool hands them out (sweep-pool.ts).
import { createIau76Fk5Model, type EopTable } from "../../core/frames/earth-orientation.ts";
import { setEarthOrientationModel } from "../../core/frames/frames.ts";
import type { StudyAnalysis } from "../../core/study/study.ts";
import { runSweepPoint, type SweepAxis, type SweepPoint, type SweepRun } from "../../core/study/sweep.ts";
import type { Mission } from "../../core/types.ts";
import { loadCoverageKernel } from "../analysis/load-coverage-kernel.ts";

export interface SweepJob {
  readonly mission: Mission;
  readonly axes: readonly SweepAxis[];
  readonly analyses: readonly StudyAnalysis[];
  readonly points: readonly SweepPoint[];
  readonly eop: EopTable | null;
}
/** The job comes first, then the number of each point to run. */
export type SweepRequest = SweepJob | number;
export type SweepResponse = SweepRun;

let job: SweepJob | null = null;

globalThis.addEventListener("message", (event: MessageEvent<SweepRequest>) => {
  const request = event.data;
  if (typeof request !== "number") {
    job = request;
    setEarthOrientationModel(job.eop ? createIau76Fk5Model(job.eop) : null);
    return;
  }
  const { mission, axes, analyses, points } = job!;
  void loadCoverageKernel().then(kernel => {
    const response: SweepResponse = runSweepPoint(mission, axes, analyses, request, kernel, points[request]);
    globalThis.postMessage(response);
  });
});
