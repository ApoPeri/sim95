import type { ControlLoopComparison } from "../core/control-loop.ts";
import type { ContactOptions, ContactWindow } from "../core/contacts.ts";
import type { AnalysisProgress, CoverageOptions, CoverageResult } from "../core/coverage.ts";
import type { ContactTargetRef, SensorContactOptions, SensorContactsResult } from "../core/sensor-contacts.ts";
import type { EopTable } from "../core/earth-orientation.ts";
import type { StudyProgress, StudyRun } from "../core/study-runner.ts";
import type { Mission } from "../core/types.ts";

export type CoverageEngine = "wasm" | "typescript";

export type AnalysisKind = "coverage" | "contacts" | "sensorContacts" | "controlLoop" | "study";

export interface ContactsResult {
  readonly options: ContactOptions;
  readonly satelliteId: string;
  readonly stationId: string;
  readonly windows: readonly ContactWindow[];
}

export type AnalysisRequest = AnalysisJob & {
  /** Earth-orientation table for IAU-76/FK5 frames; null selects the simplified frames. */
  readonly eop?: EopTable | null;
};

export type AnalysisJob =
  | { readonly jobId: number; readonly kind: "coverage"; readonly mission: Mission; readonly options: CoverageOptions }
  | { readonly jobId: number; readonly kind: "contacts"; readonly mission: Mission; readonly options: ContactOptions; readonly satelliteId: string; readonly stationId: string }
  | { readonly jobId: number; readonly kind: "sensorContacts"; readonly mission: Mission; readonly options: SensorContactOptions; readonly observerIds: readonly string[]; readonly targets: readonly ContactTargetRef[] }
  | { readonly jobId: number; readonly kind: "controlLoop"; readonly mission: Mission }
  /** Every declared analysis for every case; `mission` is the study with no case applied. */
  | { readonly jobId: number; readonly kind: "study"; readonly mission: Mission };

export type AnalysisResponse =
  | { readonly type: "progress"; readonly jobId: number; readonly kind: AnalysisKind; readonly progress: AnalysisProgress | StudyProgress }
  | { readonly type: "result"; readonly jobId: number; readonly kind: "coverage"; readonly result: CoverageResult; readonly engine: CoverageEngine }
  | { readonly type: "result"; readonly jobId: number; readonly kind: "contacts"; readonly result: ContactsResult }
  | { readonly type: "result"; readonly jobId: number; readonly kind: "sensorContacts"; readonly result: SensorContactsResult }
  | { readonly type: "result"; readonly jobId: number; readonly kind: "controlLoop"; readonly result: ControlLoopComparison }
  | { readonly type: "result"; readonly jobId: number; readonly kind: "study"; readonly result: StudyRun }
  | { readonly type: "error"; readonly jobId: number; readonly kind: AnalysisKind; readonly message: string };
