import type { PassOverlay } from "./viewer/viewer.ts";
import type { WorkbenchContext } from "./context.ts";
import type { StudyView } from "../core/study/study.ts";
import type { Mission } from "../core/types.ts";

export interface ClassicContext extends WorkbenchContext {
  report(message: string): void;
  showResults(title: string, body: string): void;
  registerAction(name: string, action: () => void): void;
  runAction(name: string): void;
  showTab(tab: string): void;
  focusAsset(kind: "satellite" | "station" | "mover" | "constellation" | "moon", id: string | null): void;
  setSimulationTime(timeUnixS: number): void;
  setTargetPasses(overlay: PassOverlay | null): void;
  getRfFootprintStats(): { minEirpDbm: number; maxEirpDbm: number; samples: number } | null;
  getFieldFootprintStats(kind: "gsd" | "custom"): { minValue: number; maxValue: number; samples: number } | null;
  /** The open study with no case applied (what the analyses run on). */
  getStudyBase(): Mission;
  /** Applies one of the study's cases, or the base scenario for null. */
  selectStudyCase(caseId: string | null): void;
  applyStudyView(view: StudyView): void;
  captureStudyView(): StudyView;
}
