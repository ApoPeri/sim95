import type { PassOverlay } from "./viewer/viewer.ts";
import type { WorkbenchContext } from "./context.ts";
import type { SatelliteEdits } from "./satellite-edits.ts";
import type { StudyView } from "../core/study/study.ts";
import type { Mission } from "../core/types.ts";

export interface ClassicContext extends WorkbenchContext {
  report(message: string): void;
  /** Edits that may change a low-thrust flight go through here: it is planned away from the page. */
  readonly edits: SatelliteEdits;
  showResults(title: string, body: string): void;
  registerAction(name: string, action: () => void): void;
  runAction(name: string): void;
  showTab(tab: string): void;
  focusAsset(kind: "satellite" | "station" | "mover" | "constellation" | "moon", id: string | null): void;
  /** The point on Earth or the Moon at the middle of the 3D view; null when it looks past both. */
  viewCentre(): { readonly body: "earth" | "moon"; readonly latitudeRad: number; readonly longitudeRad: number } | null;
  /** Moves the clock, and stops it there. */
  setSimulationTime(timeUnixS: number): void;
  clockRunning(): boolean;
  resumeClock(): void;
  setTargetPasses(overlay: PassOverlay | null): void;
  getRfFootprintStats(): { minEirpDbm: number; maxEirpDbm: number; samples: number } | null;
  getFieldFootprintStats(kind: "gsd" | "custom"): { minValue: number; maxValue: number; samples: number } | null;
  /** The open study with no case applied (what the analyses run on). */
  getStudyBase(): Mission;
  /** Applies one of the study's cases, or the base scenario for null. Parameters set stay set. */
  selectStudyCase(caseId: string | null): void;
  /** Parameter values set on top of the case (id → value in the parameter's units). */
  getStudyParameters(): Readonly<Record<string, unknown>>;
  /** Sets a study parameter; null goes back to the value the case or base gives it. */
  setStudyParameter(id: string, value: unknown): void;
  applyStudyView(view: StudyView): void;
  captureStudyView(): StudyView;
}
