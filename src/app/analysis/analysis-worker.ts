import { compareControlLoop } from "../../core/maneuvers/control-loop.ts";
import { predictContacts } from "../../core/access/contacts.ts";
import { analyzeCoverage, type AnalysisProgress } from "../../core/access/coverage.ts";
import type { CoverageVisibilityKernel } from "../../core/access/coverage-kernel.ts";
import { createIau76Fk5Model } from "../../core/frames/earth-orientation.ts";
import { getEarthOrientationModel, setEarthOrientationModel } from "../../core/frames/frames.ts";
import { findSensorContacts } from "../../core/access/sensor-contacts.ts";
import { runStudy } from "../../core/study/study-runner.ts";
import { instantiateCoverageVisibilityKernel } from "../../wasm/coverage-visibility-kernel.ts";
import coverageKernelUrl from "../../wasm/build/coverage-visibility.wasm?url";
import type { AnalysisRequest, AnalysisResponse } from "./analysis-protocol.ts";

function send(response: AnalysisResponse): void {
  globalThis.postMessage(response);
}

function drain<T>(analysis: Generator<AnalysisProgress, T, void>, request: AnalysisRequest): T {
  let lastPosted = 0;
  for (;;) {
    const next = analysis.next();
    if (next.done) return next.value;
    const { completed, total } = next.value;
    if (lastPosted === 0 || completed === total || completed - lastPosted >= Math.max(1, Math.ceil(total / 100))) {
      send({ type: "progress", jobId: request.jobId, kind: request.kind, progress: next.value });
      lastPosted = completed;
    }
  }
}

let coverageKernel: Promise<CoverageVisibilityKernel | undefined> | undefined;

function loadCoverageKernel(): Promise<CoverageVisibilityKernel | undefined> {
  coverageKernel ??= fetch(coverageKernelUrl)
    .then(response => {
      if (!response.ok) throw new Error(`coverage kernel request failed with HTTP ${response.status}`);
      return response.arrayBuffer();
    })
    .then(instantiateCoverageVisibilityKernel)
    .catch(() => undefined);
  return coverageKernel;
}

// Match the main thread's frames; the table is re-sent with each job but only
// rebuilt into a model when its id changes.
function applyFrames(request: AnalysisRequest): void {
  if (request.eop === undefined) return;
  if (request.eop === null) { setEarthOrientationModel(null); return; }
  if (getEarthOrientationModel().eop?.id !== request.eop.id) setEarthOrientationModel(createIau76Fk5Model(request.eop));
}

async function run(request: AnalysisRequest): Promise<void> {
  const { jobId, kind } = request;
  try {
    applyFrames(request);
    send({ type: "progress", jobId, kind, progress: { completed: 0, total: 1 } });
    if (request.kind === "coverage") {
      const kernel = await loadCoverageKernel();
      send({ type: "result", jobId, kind: "coverage", result: drain(analyzeCoverage(request.mission, request.options, kernel), request), engine: kernel && (request.options.body !== "moon" || kernel.setBodyRadii) ? "wasm" : "typescript" });
      return;
    }
    if (request.kind === "controlLoop") {
      if (!request.mission.controlLoop) throw new RangeError("This scenario has no control loop");
      send({ type: "result", jobId, kind: "controlLoop", result: compareControlLoop(request.mission, request.mission.controlLoop) });
      return;
    }
    if (request.kind === "study") {
      // Every step is a whole analysis, so report each one.
      const study = runStudy(request.mission, { ...(await loadCoverageKernel().then(kernel => kernel ? { coverageKernel: kernel } : {})) });
      for (;;) {
        const next = study.next();
        if (next.done) { send({ type: "result", jobId, kind: "study", result: next.value }); return; }
        send({ type: "progress", jobId, kind, progress: next.value });
      }
    }
    if (request.kind === "sensorContacts") {
      send({ type: "result", jobId, kind: "sensorContacts", result: drain(findSensorContacts(request.mission, request.observerIds, request.targets, request.options), request) });
      return;
    }
    const windows = predictContacts(request.mission, request.satelliteId, request.stationId, request.options);
    send({ type: "progress", jobId, kind, progress: { completed: 1, total: 1 } });
    send({ type: "result", jobId, kind: "contacts", result: {
      options: request.options, satelliteId: request.satelliteId, stationId: request.stationId, windows,
    } });
  } catch (error) {
    send({ type: "error", jobId, kind, message: error instanceof Error ? error.message : String(error) });
  }
}

globalThis.addEventListener("message", (event: MessageEvent<AnalysisRequest>) => { void run(event.data); });
